"""Local format recovery must preserve decisions and retain ambiguous failures."""

import copy

import pytest
from pydantic import ValidationError
from test_content_module_protocol import compact_synthetic_response, module_payload

from liming_analyzer.content_module_protocol import (
    CompactProtocolError,
    create_compact_response_model,
    decode_compact_response,
    normalize_compact_response_shape,
    prepare_compact_request,
)

MODULE = "text_expression_value"


def fixture():
    wire, context = prepare_compact_request(MODULE, module_payload(MODULE))
    raw = compact_synthetic_response(MODULE, wire, 6000)
    model = create_compact_response_model(MODULE, dimension_count=len(wire["d"]))
    return context, raw, model


def test_single_information_type_array_is_repaired_before_sdk_and_cached_decode():
    context, raw, model = fixture()
    expected = decode_compact_response(raw, context)
    raw["u"][0]["t"] = [raw["u"][0]["t"]]
    original = copy.deepcopy(raw)
    parsed = model.model_validate(raw).model_dump(mode="json")
    assert type(parsed["u"][0]["t"]) is int
    assert decode_compact_response(parsed, context) == expected
    assert decode_compact_response(raw, context) == expected
    assert raw == original


@pytest.mark.parametrize("value", [[], [True], [1.0], ["3"], [3, 4], [-1], [10], True])
def test_ambiguous_information_types_remain_invalid(value):
    context, raw, model = fixture()
    raw["u"][0]["t"] = value
    with pytest.raises(ValidationError):
        model.model_validate(raw)
    with pytest.raises(CompactProtocolError):
        decode_compact_response(raw, context)


def test_identical_classification_duplicates_preserve_all_requested_results():
    context, raw, model = fixture()
    expected = decode_compact_response(raw, context)
    raw["c"].insert(2, copy.deepcopy(raw["c"][1]))
    original = copy.deepcopy(raw)
    parsed = model.model_validate(raw).model_dump(mode="json")
    assert len(parsed["c"]) == len(context.dimensions)
    assert decode_compact_response(parsed, context) == expected
    assert decode_compact_response(raw, context) == expected
    assert raw == original


def test_conflicting_duplicate_cannot_be_truncated_or_merged():
    context, raw, model = fixture()
    conflict = {**raw["c"][0], "r": "different explanation"}
    raw["c"].append(conflict)
    with pytest.raises(ValidationError):
        model.model_validate(raw)
    with pytest.raises(CompactProtocolError, match="compact_c_count"):
        decode_compact_response(raw, context)


def test_duplicate_with_a_missing_requested_dimension_cannot_hide_the_omission():
    context, raw, _model = fixture()
    raw["c"][-1] = copy.deepcopy(raw["c"][0])
    with pytest.raises(CompactProtocolError, match="compact_duplicate_dimension"):
        decode_compact_response(raw, context)


@pytest.mark.parametrize("state", [1, 2])
def test_unrequested_empty_placeholder_is_removed_only_after_reference_validation(state):
    context, raw, model = fixture()
    expected = decode_compact_response(raw, context)
    raw["c"].append({"d": len(context.dimensions), "s": state, "e": [0]})
    original = copy.deepcopy(raw)
    normalized = normalize_compact_response_shape(
        raw, dimension_count=len(context.dimensions),
        information_type_count=len(context.information_type_ids),
    )
    assert len(normalized["c"]) == len(context.dimensions) + 1
    with pytest.raises(ValidationError):
        model.model_validate(raw)
    assert decode_compact_response(raw, context) == expected
    assert raw == original


@pytest.mark.parametrize("extra", [
    {"s": 0, "t": [0]}, {"s": 3}, {"t": [0]}, {"p": 0}, {"r": "unrequested claim"},
    {"e": [-1]}, {"e": [True]}, {"e": [9999]}, {"e": [0, 0]}, {"extra": 1},
])
def test_foreign_claims_or_bad_references_cannot_disappear_as_placeholders(extra):
    context, raw, _model = fixture()
    raw["c"].append({"d": len(context.dimensions), "s": 1, "e": [0], **extra})
    with pytest.raises(CompactProtocolError, match="compact_c_count|compact_evidence_index"):
        decode_compact_response(raw, context)


def test_unrequested_placeholder_cannot_cover_a_missing_requested_dimension():
    context, raw, _model = fixture()
    raw["c"].pop()
    raw["c"].extend([
        {"d": len(context.dimensions), "s": 1, "e": [0]},
        {"d": len(context.dimensions) + 1, "s": 1, "e": [0]},
    ])
    with pytest.raises(CompactProtocolError, match="compact_c_count"):
        decode_compact_response(raw, context)


def test_json_type_differences_are_not_treated_as_identical_duplicate_evidence():
    context, raw, _model = fixture()
    row = next(row for row in raw["c"] if row.get("s") == 0)
    row["e"] = [0]
    raw["c"].append({**copy.deepcopy(row), "e": [False]})
    with pytest.raises(CompactProtocolError, match="compact_evidence_index"):
        decode_compact_response(raw, context)


def test_optional_empty_g_and_u_lists_default_when_omitted_or_null():
    wire, context = prepare_compact_request("visual", module_payload("visual"))
    raw = compact_synthetic_response("visual", wire, 6000)
    expected = decode_compact_response(raw, context)
    for variant in (
        {"c": raw["c"], "f": raw["f"]},
        {"c": raw["c"], "g": None, "u": None, "f": raw["f"]},
    ):
        assert decode_compact_response(variant, context) == expected
    with pytest.raises(CompactProtocolError, match="compact_response_shape"):
        decode_compact_response({"c": raw["c"], "g": [], "u": []}, context)
    with pytest.raises(CompactProtocolError, match="compact_response_shape"):
        decode_compact_response({"g": [], "u": [], "f": raw["f"]}, context)


def test_benign_null_or_blank_fields_on_classifications_and_segments_are_normalized():
    context, raw, _model = fixture()
    expected = decode_compact_response(raw, context)
    non_known = next(row for row in raw["c"] if row.get("s") != 0)
    non_known["t"] = None
    non_known["e"] = None
    non_known["r"] = "   "
    original = copy.deepcopy(raw)
    assert decode_compact_response(raw, context) == expected
    assert raw == original

    wire, visual_context = prepare_compact_request("text_topic_structure_audience", module_payload("text_topic_structure_audience"))
    topic_raw = compact_synthetic_response("text_topic_structure_audience", wire, 6000)
    if topic_raw["g"]:
        untyped_segment = {"k": "topic_subject", "t": None, "e": topic_raw["g"][0]["e"], "x": topic_raw["g"][0]["x"]}
        normalized = normalize_compact_response_shape(
            {**topic_raw, "g": [untyped_segment]},
            dimension_count=len(wire["d"]),
            information_type_count=len(visual_context.information_type_ids),
        )
        assert normalized["g"][0]["t"] == []


def test_identical_duplicate_findings_are_deduplicated_while_conflicts_remain_invalid():
    context, raw, _model = fixture()
    expected = decode_compact_response(raw, context)
    duplicated = copy.deepcopy(raw)
    duplicated["f"].append(copy.deepcopy(duplicated["f"][0]))
    assert decode_compact_response(duplicated, context) == expected

    conflicting = copy.deepcopy(raw)
    conflicting["f"].append({**copy.deepcopy(conflicting["f"][0]), "x": "不同的结论文字"})
    with pytest.raises(CompactProtocolError, match="compact_f_count|finding_section_invalid"):
        decode_compact_response(conflicting, context)

    short_conflict = copy.deepcopy(raw)
    short_conflict["f"] = [short_conflict["f"][0], {**copy.deepcopy(short_conflict["f"][0]), "x": "不同的结论文字"}]
    with pytest.raises(CompactProtocolError, match="finding_section_invalid"):
        decode_compact_response(short_conflict, context)
