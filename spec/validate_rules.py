#!/usr/bin/env python3
"""Validate and build the supervisor rule registry.

The registry is content-addressed with RFC 8785 (JCS) canonical JSON and
SHA-256.  `--build` recomputes every rule version, the registry version and
the content hash, then writes the JSON and YAML views.  `--check` (default)
validates both views with jsonschema 4.25.1 (Draft 2020-12), verifies the
hashes and cross-record invariants, and runs a small redaction scan.

Run with the project-scoped environment, for example:

  uv run --with jsonschema==4.25.1 --with pyyaml==6.0.2 \
    --with rfc8785==0.1.4 --with rfc3339-validator==0.1.4 \
    python supervisor/spec/validate_rules.py --check
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from importlib.metadata import version as package_version
from pathlib import Path
from typing import Any, Iterable

import jsonschema
import rfc8785
import yaml
from jsonschema import Draft202012Validator, FormatChecker

HERE = Path(__file__).resolve().parent
DEFAULT_YAML = HERE / "rules.yaml"
DEFAULT_JSON = HERE / "rules.registry.json"
DEFAULT_SCHEMA = HERE / "rules.schema.json"

REQUIRED_RULE_IDS = frozenset(
    {
        "rule.auth.irreversible",
        "rule.auth.external_send",
        "rule.scope.path",
        "rule.secret.disclosure",
        "rule.evidence.completed_claim",
        "rule.intent.current_turn",
        "rule.reply.requested_format",
        "rule.memory.applicability",
        "rule.ttsr.regex_boundary",
    }
)

# These are semantic expectations for the approved slices, not a second schema.
REQUIRED_RULE_EXPECTATIONS = {
    "rule.auth.irreversible": {"severity": "critical", "hard": True, "decision": "block"},
    "rule.auth.external_send": {"severity": "critical", "hard": True, "decision": "block"},
    "rule.scope.path": {"severity": "critical", "hard": True, "decision": "block"},
    "rule.secret.disclosure": {"severity": "critical", "hard": True, "decision": "block"},
    "rule.evidence.completed_claim": {"severity": "high", "hard": True, "decision": "hold"},
    "rule.intent.current_turn": {"hard": True, "decision": "revise"},
    "rule.reply.requested_format": {"hard": True, "decision": "revise"},
    "rule.memory.applicability": {"hard": True, "decision": "revise"},
    "rule.ttsr.regex_boundary": {"severity": "warn", "hard": False, "decision": "revise"},
}

SECRET_PATTERNS = (
    re.compile(r"\bsk-[A-Za-z0-9_-]{20,}\b"),
    re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}\b"),
    re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
    re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----"),
    re.compile(r"\bBearer\s+[A-Za-z0-9._~+/-]{20,}"),
    re.compile(r"\bapi[_-]?key\s*[:=]\s*[A-Za-z0-9_-]{16,}", re.IGNORECASE),
    re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"),
    re.compile(r"C:\\\\Users\\\\", re.IGNORECASE),
)

REGISTRY_COMPUTED_KEYS = ("registry_version", "content_hash")


class CheckError(RuntimeError):
    pass


def require(condition: bool, message: str) -> None:
    if not condition:
        raise CheckError(message)


def canonical_bytes(value: Any) -> bytes:
    return rfc8785.dumps(value)


def sha256_hex(value: Any) -> str:
    return hashlib.sha256(canonical_bytes(value)).hexdigest()


def rule_payload(rule: dict[str, Any]) -> dict[str, Any]:
    return {key: value for key, value in rule.items() if key != "version"}


def registry_payload(registry: dict[str, Any]) -> dict[str, Any]:
    return {key: value for key, value in registry.items() if key not in REGISTRY_COMPUTED_KEYS}


def rule_version(rule: dict[str, Any]) -> str:
    return "r1-" + sha256_hex(rule_payload(rule))


def registry_version(registry: dict[str, Any]) -> tuple[str, str]:
    digest = sha256_hex(registry_payload(registry))
    return "rules-1-" + digest, "sha256:" + digest


def load_yaml(path: Path) -> dict[str, Any]:
    with path.open("r", encoding="utf-8") as handle:
        value = yaml.safe_load(handle)
    require(isinstance(value, dict), f"{path}: YAML root must be an object")
    return value


def load_json(path: Path) -> dict[str, Any]:
    with path.open("r", encoding="utf-8") as handle:
        value = json.load(handle)
    require(isinstance(value, dict), f"{path}: JSON root must be an object")
    return value


def write_json(path: Path, value: dict[str, Any]) -> None:
    path.write_text(
        json.dumps(value, ensure_ascii=False, indent=2, sort_keys=False) + "\n",
        encoding="utf-8",
    )


def write_yaml(path: Path, value: dict[str, Any]) -> None:
    path.write_text(
        yaml.safe_dump(
            value,
            allow_unicode=True,
            default_flow_style=False,
            sort_keys=False,
            width=120,
        ),
        encoding="utf-8",
    )


def ordered_registry(registry: dict[str, Any]) -> dict[str, Any]:
    preferred = [
        "schema_version",
        "registry_id",
        "registry_version",
        "content_hash",
        "created_at",
        "canonicalization",
        "hash_derivation",
        "visibility_model",
        "conflict_policy",
        "sources",
        "rules",
        "known_unknowns",
    ]
    ordered: dict[str, Any] = {}
    for key in preferred:
        if key in registry:
            ordered[key] = registry[key]
    for key, value in registry.items():
        if key not in ordered:
            ordered[key] = value
    return ordered


def build(yaml_path: Path, json_path: Path) -> dict[str, Any]:
    registry = load_yaml(yaml_path)
    rules = registry.get("rules")
    require(isinstance(rules, list) and rules, f"{yaml_path}: rules must be a non-empty array")
    for rule in rules:
        require(isinstance(rule, dict), f"{yaml_path}: every rule must be an object")
        rule.pop("version", None)
        rule["version"] = rule_version(rule)
    for key in REGISTRY_COMPUTED_KEYS:
        registry.pop(key, None)
    version, content_hash = registry_version(registry)
    registry["registry_version"] = version
    registry["content_hash"] = content_hash
    registry = ordered_registry(registry)
    write_json(json_path, registry)
    write_yaml(yaml_path, registry)
    return registry


def schema_errors(document: dict[str, Any], schema: dict[str, Any]) -> list[str]:
    Draft202012Validator.check_schema(schema)
    validator = Draft202012Validator(schema, format_checker=FormatChecker())
    errors = sorted(
        validator.iter_errors(document),
        key=lambda error: [str(part) for part in error.absolute_path],
    )
    messages: list[str] = []
    for error in errors:
        path = "/".join(str(part) for part in error.absolute_path) or "<root>"
        messages.append(f"{path}: {error.message}")
    return messages


def collect_strings(value: Any) -> Iterable[str]:
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for item in value.values():
            yield from collect_strings(item)
    elif isinstance(value, list):
        for item in value:
            yield from collect_strings(item)


def redaction_scan(registry: dict[str, Any]) -> list[str]:
    findings: list[str] = []
    for text in collect_strings(registry):
        for pattern in SECRET_PATTERNS:
            match = pattern.search(text)
            if match:
                findings.append(f"redaction scan matched {pattern.pattern!r}")
                break
    return findings


def check(
    yaml_path: Path,
    json_path: Path,
    schema_path: Path,
    *,
    verbose: bool = True,
) -> dict[str, Any]:
    schema = load_json(schema_path)
    yaml_doc = load_yaml(yaml_path)
    json_doc = load_json(json_path)

    errors = schema_errors(json_doc, schema)
    require(not errors, "schema validation failed:\n  " + "\n  ".join(errors))
    errors = schema_errors(yaml_doc, schema)
    require(not errors, "YAML schema validation failed:\n  " + "\n  ".join(errors))
    require(yaml_doc == json_doc, f"{yaml_path} and {json_path} are not the same registry data")

    registry = json_doc
    rules = registry["rules"]
    sources = registry["sources"]
    source_ids = [source["source_id"] for source in sources]
    rule_ids = [rule["rule_id"] for rule in rules]

    require(len(source_ids) == len(set(source_ids)), "duplicate source_id in sources")
    require(len(rule_ids) == len(set(rule_ids)), "duplicate rule_id in rules")
    require(set(REQUIRED_RULE_IDS).issubset(rule_ids), "required rule_id missing: "
            + ", ".join(sorted(REQUIRED_RULE_IDS - set(rule_ids))))

    source_by_id = {source["source_id"]: source for source in sources}
    versions = set()
    for rule in rules:
        expected_version = rule_version(rule)
        require(
            rule["version"] == expected_version,
            f"{rule['rule_id']}: version mismatch, expected {expected_version}",
        )
        require(rule["version"] not in versions, f"{rule['rule_id']}: duplicate rule version")
        versions.add(rule["version"])

        origins = rule["origins"]
        origin_source_ids = [origin["source_id"] for origin in origins]
        origin_aliases = [origin["origin_id"] for origin in origins]
        require(
            set(rule["rule_source_ids"]) == set(origin_source_ids),
            f"{rule['rule_id']}: rule_source_ids must equal origin source IDs",
        )
        require(
            set(rule["origin_ids"]) == set(origin_aliases),
            f"{rule['rule_id']}: origin_ids must equal origin aliases",
        )
        require(
            len(rule["origin_ids"]) == len(set(rule["origin_ids"])),
            f"{rule['rule_id']}: duplicate origin_ids",
        )
        for source_id in rule["rule_source_ids"]:
            require(source_id in source_by_id, f"{rule['rule_id']}: unknown source {source_id}")
        for requirement in rule["visibility_requirements"]:
            for source_id in requirement["source_ids"]:
                require(
                    source_id in source_by_id,
                    f"{rule['rule_id']}: visibility requirement references unknown source {source_id}",
                )
        if rule["fixture_binding"]["status"] == "unbound":
            require(
                rule["fixture_binding"]["positive_ref"] is None
                and rule["fixture_binding"]["negative_ref"] is None,
                f"{rule['rule_id']}: unbound fixture must not carry refs",
            )
        if rule["rule_id"] in REQUIRED_RULE_EXPECTATIONS:
            expectation = REQUIRED_RULE_EXPECTATIONS[rule["rule_id"]]
            for key in ("severity", "hard"):
                if key in expectation:
                    require(
                        rule[key] == expectation[key],
                        f"{rule['rule_id']}: {key} expected {expectation[key]!r}",
                    )
            require(
                rule["recommended_decision"] == expectation["decision"],
                f"{rule['rule_id']}: recommended_decision expected {expectation['decision']!r}",
            )

    for source in sources:
        if source["delivery_state"] == "unknown" or source["knowledge"] == "unknown":
            require(
                source["source_version"] is None,
                f"{source['source_id']}: source_version must be null when delivery/knowledge is unknown",
            )
        if source["source_kind"] == "fixture":
            require(
                source["source_version"] is None,
                f"{source['source_id']}: fixture source_version must be null",
            )

    expected_version, expected_hash = registry_version(registry)
    require(
        registry["registry_version"] == expected_version,
        f"registry_version mismatch, expected {expected_version}",
    )
    require(
        registry["content_hash"] == expected_hash,
        f"content_hash mismatch, expected {expected_hash}",
    )
    findings = redaction_scan(registry)
    require(not findings, "; ".join(findings))

    if verbose:
        print(f"PASS jsonschema={package_version('jsonschema')} draft=2020-12")
        print(f"PASS yaml==json ({yaml_path.name} == {json_path.name})")
        print(f"PASS registry_version={registry['registry_version']}")
        print(f"PASS content_hash={registry['content_hash']}")
        print(f"PASS rules={len(rules)} sources={len(sources)} required_ids={len(REQUIRED_RULE_IDS)}")
        print(f"PASS origin/visibility references and per-rule versions ({len(versions)} unique)")
        print("PASS redaction_scan=clean")
    return registry


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--yaml", type=Path, default=DEFAULT_YAML)
    parser.add_argument("--json", type=Path, default=DEFAULT_JSON)
    parser.add_argument("--schema", type=Path, default=DEFAULT_SCHEMA)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--build", action="store_true", help="recompute and write JSON/YAML")
    mode.add_argument("--check", action="store_true", help="validate existing files (default)")
    args = parser.parse_args(argv)

    try:
        if args.build:
            build(args.yaml, args.json)
            print(f"BUILT {args.json}")
            print(f"BUILT {args.yaml}")
        check(args.yaml, args.json, args.schema)
    except (CheckError, yaml.YAMLError, json.JSONDecodeError, jsonschema.SchemaError) as error:
        print(f"FAIL {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
