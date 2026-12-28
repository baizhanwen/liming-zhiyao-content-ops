"""Synthetic v12 integration: no external transport or private video fixtures."""
import copy
import json
from dataclasses import replace
from unittest.mock import patch

import pytest
from instructor.core.exceptions import FailedAttempt, InstructorRetryException
from openai.types.chat import ChatCompletionMessageFunctionToolCall
from pydantic import ValidationError
from test_content_provider_integration import LegacyResponse, inputs
from test_unified_analysis import Ledger, OfflineSdk, payload_of, response_completion

from liming_analyzer.api_client import ClaimedJob
from liming_analyzer.content_analysis import MODULES, estimate_content_tokens
from liming_analyzer.content_module_protocol import create_compact_response_model
from liming_analyzer.providers import InstructorStructureAnalyzer


class ReviewedSdk(OfflineSdk):
    def __init__(self, *, pending=(), length=False, repair=False):
        super().__init__()
        self.pending, self.length, self.repair = set(pending), length, repair

    def create_with_completion(self, **arguments):
        payload = payload_of(arguments)
        model = arguments['response_model']
        if model.__name__ == 'ContextualCleanupResponse':
            self.calls.append({'task': 'canonical_review', **arguments})
            value = {'text': payload['text']}
            if self.mutate_canonical:
                value = self.mutate_canonical(value)
            return model.model_validate(value), response_completion()
        if model.__name__ != 'CanonicalReviewResponse':
            return super().create_with_completion(**arguments)
        task = 'canonical_repair' if any('previous_uncertain' in row for row in payload['segments']) else 'canonical_review'
        self.calls.append({'task': task, **arguments})
        if self.length and sum(row['task'].startswith('canonical_') for row in self.calls) == 1:
            from openai import LengthFinishReasonError
            raise LengthFinishReasonError(completion=response_completion(finish_reason='length'))
        # Same synthetic source except explicit uncertain slots. The model must
        # never be allowed to turn these slots into facts by their old index.
        value = {'patches': [], 'uncertain': [{'s': index, 'reason': '需要听原片核对'} for index in self.pending], 'punctuation': []}
        if self.repair:
            value['uncertain'] = []
        return model.model_validate(value), response_completion()


def review_inputs():
    media, transcript, visuals = inputs()
    middle = replace(transcript.segments[0], start_ms=2300, end_ms=2600, text='这部分请看画面。')
    return media, replace(transcript, segments=(transcript.segments[0], middle, transcript.segments[1])), visuals


def run_reviewed(sdk=None, *, checkpoint=None, retry_ids=None, targets=None, source=None, custom_inputs=None, legacy=False):
    sdk = sdk or ReviewedSdk()
    ledger, checkpoints = Ledger(), []
    analyzer = InstructorStructureAnalyzer(api_key='', base_url='https://synthetic.invalid', model='synthetic',
        provider='minimax', client=sdk, report_model=LegacyResponse, generate_content_features=True,
        generate_unified_report=True, generate_reviewed_report=True, call_recorder=ledger)
    analyzer.set_unified_checkpoint(lambda value: checkpoints.append(copy.deepcopy(value)))
    cp = {'unified_progress': checkpoint} if checkpoint else {}
    if retry_ids: cp['retry_review_segment_ids'] = retry_ids
    if targets: cp['retry_module_keys'] = targets
    job = ClaimedJob('reviewed-synthetic', 'org', 'project', 'video', 'upload', 'analyzing', 84, 1,
                     source or {}, analysis_profile='max', checkpoint=cp or None)
    if legacy:
        # Seed an old in-flight review. Resumes below use real source/method detection.
        with patch('liming_analyzer.reviewed_analysis._historical_review', return_value=True):
            return analyzer.analyze(job, *(custom_inputs or review_inputs())), sdk, ledger, checkpoints
    return analyzer.analyze(job, *(custom_inputs or review_inputs())), sdk, ledger, checkpoints


def test_one_uncertain_sentence_retains_full_script_and_all_independent_modules():
    result, sdk, _ledger, checkpoints = run_reviewed(ReviewedSdk(pending={2}), legacy=True)
    doc = result.report['unified_report']
    assert result.schema_version == 'analysis.v12'
    assert doc['canonical']['status'] == 'needs_review'
    assert doc['outcome']['review_segment_count'] == 1
    assert [row['source_segment_id'] for row in doc['canonical']['segments']] == ['transcript:0001', 'transcript:0002', 'transcript:0003']
    assert all(row['status'] == 'completed' for row in doc['sections']), doc['validation']
    assert doc['status'] == 'complete' and doc['validation']['passed']
    assert not doc['canonical']['validation']['passed']
    assert 'transcript:0002' not in {row['id'] for row in result.report['content_analysis']['evidence_registry']}
    assert doc['canonical']['segments'][1]['original_text'] not in result.report['spoken_script']
    assert any('待核对' in row for row in doc['canonical']['paragraphs'])
    assert checkpoints[-1]['canonical'] and set(checkpoints[-1]['modules']) == set(MODULES)
    assert sum(row['task'].startswith('canonical_') for row in sdk.calls) == 1  # Plain uncertainty cannot benefit from an identical repair question.


def test_missing_first_frame_observation_preserves_sections_and_reports_coverage_gap():
    media, transcript, visuals = review_inputs()
    first_frame = visuals.keyframes[0].timestamp_ms
    visuals = replace(visuals, observations=tuple(row for row in visuals.observations if row.start_ms != first_frame))

    result, *_ = run_reviewed(source={'transcript_review_enabled': False}, custom_inputs=(media, transcript, visuals))

    report = result.report['unified_report']
    content = result.report['content_analysis']
    assert report['status'] == content['status'] == 'partial'
    assert all(row['status'] == 'completed' and row['findings'] for row in report['sections'])
    assert report['validation'] == content['validation'] == {
        'passed': False, 'issues': ['visual:required_opening_evidence_incomplete'],
    }


def test_missing_topic_citation_keeps_supported_findings_and_never_invents_a_label():
    from test_content_module_protocol import compact_synthetic_response

    def missing_citation(module, wire, budget):
        raw = compact_synthetic_response(module, wire, budget)
        if module == MODULES[0]:
            index = next(row["i"] for row in wire["d"] if row["n"] == "选题粒度")
            raw["c"][index]["e"] = []
        return raw

    with patch("test_unified_analysis.compact_synthetic_response", side_effect=missing_citation):
        result, sdk, _, checkpoints = run_reviewed()
    section = result.report["unified_report"]["sections"][0]
    assert section["status"] == "completed" and section["findings"]
    assert all(row["evidence_ids"] for row in section["findings"])
    assert sdk.attempts["content_classification:" + MODULES[0]] == 1
    rows = checkpoints[-1]["modules"][MODULES[0]]["response"]["classifications"]
    row = next(row for row in rows if row["dimension_id"] == "topic.granularity")
    assert row["state"] == "unknown" and row["reason"] == "classification_evidence_missing"
    assert row["tags"] is row["primary_tag"] is None and row["evidence_ids"] == []
    assert any(row["state"] == "known" and row["evidence_ids"] for row in rows)


@pytest.mark.parametrize("review_enabled", [True, False])
def test_retry_of_missing_text_module_preserves_findings_with_incomplete_opening_coverage(review_enabled):
    media, transcript, visuals = review_inputs()
    visuals = replace(visuals, observations=tuple(
        row for row in visuals.observations if row.start_ms != visuals.keyframes[0].timestamp_ms
    ))
    source = {'transcript_review_enabled': review_enabled}
    target = 'text_topic_structure_audience'
    sdk = ReviewedSdk()
    sdk.failures = {f'content_classification:{target}': ['timeout']}
    first, _, _, checkpoints = run_reviewed(sdk, source=source, custom_inputs=(media, transcript, visuals))
    first_sections = {row['key']: row for row in first.report['unified_report']['sections']}
    assert first_sections[target]['status'] == 'failed'
    assert first_sections['visual']['status'] == 'completed' and first_sections['visual']['findings']
    assert 'visual' not in checkpoints[-1]['modules']
    assert checkpoints[-1]['partial_modules']['visual']['status'] == 'partial'

    failed_sdk = ReviewedSdk()
    failed_sdk.failures = {f'content_classification:{target}': ['timeout']}
    failed, _, _, failed_checkpoints = run_reviewed(
        failed_sdk, checkpoint=checkpoints[-1], targets=[target], source=source, custom_inputs=(media, transcript, visuals),
    )
    assert [row['task'] for row in failed_sdk.calls] == [f'content_classification:{target}']
    for row in failed.report['unified_report']['sections'][1:]:
        assert row['findings'] and row['findings'] == first_sections[row['key']]['findings']
    # A timeout with no new result can leave the previous checkpoint untouched.
    persisted = (failed_checkpoints or checkpoints)[-1]
    assert persisted['partial_modules']['visual'] == checkpoints[-1]['partial_modules']['visual']

    second, sdk, _, checkpoints = run_reviewed(
        checkpoint=persisted, targets=[target], source=source, custom_inputs=(media, transcript, visuals),
    )

    sections = {row['key']: row for row in second.report['unified_report']['sections']}
    assert [row['task'] for row in sdk.calls] == [f'content_classification:{target}', 'content_classification:synthesis']
    assert sections[target]['status'] == 'completed' and sections[target]['findings']
    assert sections['visual']['findings'] == first_sections['visual']['findings']
    assert sections['visual']['diagnostics']['reused']
    assert second.report['unified_report']['validation'] == {
        'passed': False, 'issues': ['visual:required_opening_evidence_incomplete'],
    }
    assert 'visual' not in checkpoints[-1]['modules']


def test_budget_rejected_text_retry_leaves_opening_limited_visual_and_synthesis_intact():
    media, transcript, visuals = review_inputs()
    visuals = replace(visuals, observations=tuple(
        row for row in visuals.observations if row.start_ms != visuals.keyframes[0].timestamp_ms
    ))
    target = 'text_topic_structure_audience'

    def estimate(payload):
        return 100_000 if payload.get('m') in MODULES[:2] else estimate_content_tokens(payload)

    with patch('liming_analyzer.content_analysis.estimate_content_tokens', side_effect=estimate):
        first, _, _, checkpoints = run_reviewed(ReviewedSdk(pending={2}), custom_inputs=(media, transcript, visuals), legacy=True)
        second, sdk, _, _ = run_reviewed(
            checkpoint=checkpoints[-1], targets=[target], custom_inputs=(media, transcript, visuals),
        )

    prior = {row['key']: row for row in first.report['unified_report']['sections']}
    current = {row['key']: row for row in second.report['unified_report']['sections']}
    assert current[target]['reason'] == 'input_budget_exceeded'
    assert not sdk.calls
    for key in ('visual', 'synthesis'):
        assert prior[key]['findings']
        assert current[key]['findings'] == prior[key]['findings']
        assert current[key]['diagnostics']['reused']


@pytest.mark.parametrize('retry_action', [None, 'timeout'])
def test_incomplete_or_failed_visual_retry_keeps_existing_visual_findings(retry_action):
    media, transcript, visuals = review_inputs()
    visuals = replace(visuals, observations=tuple(
        row for row in visuals.observations if row.start_ms != visuals.keyframes[0].timestamp_ms
    ))
    source = {'transcript_review_enabled': False}
    _, _, _, checkpoints = run_reviewed(source=source, custom_inputs=(media, transcript, visuals))
    first = checkpoints[-1]
    first['partial_modules']['visual']['findings'][0]['text'] = '首份报告记录的有效画面观察。'
    sdk = ReviewedSdk()
    sdk.failures = {'content_classification:visual': [retry_action]}

    result, sdk, _, checkpoints = run_reviewed(
        sdk, checkpoint=first, targets=['visual'], source=source, custom_inputs=(media, transcript, visuals),
    )

    assert [row['task'] for row in sdk.calls] == ['content_classification:visual']
    visual = next(row for row in result.report['unified_report']['sections'] if row['key'] == 'visual')
    assert visual['status'] == 'completed' and visual['diagnostics']['reused']
    assert visual['findings'][0]['text'] == first['partial_modules']['visual']['findings'][0]['text']
    assert checkpoints[-1]['partial_modules']['visual'] == first['partial_modules']['visual']


def test_length_retry_increases_tokens_and_shares_two_call_review_repair_budget():
    result, sdk, _ledger, _cp = run_reviewed(ReviewedSdk(pending={2}, length=True), legacy=True)
    calls = [row for row in sdk.calls if row['task'].startswith('canonical_')]
    assert [row.get('max_completion_tokens', row.get('max_tokens')) for row in calls] == [4500, 6000]
    assert len(calls) == 2
    assert result.report['unified_report']['canonical']['status'] == 'needs_review'
    assert any(row['key'] == 'visual' and row['status'] == 'completed' for row in result.report['unified_report']['sections'])


@pytest.mark.parametrize('tool_names', [('CompactContentResponse_visual',), ('unrelated_tool',),
                                      ('CompactContentResponse_visual', 'CompactContentResponse_visual')])
def test_visual_length_then_tool_validation_preserves_failure_within_three_call_cap(tool_names):
    task = 'content_classification:visual'
    candidate = {'c': [{'d': 99, 's': 1, 'r': 'private-model-candidate'}], 'g': [], 'u': [], 'f': []}
    response_model = create_compact_response_model('visual')
    with pytest.raises(ValidationError) as invalid:
        response_model.model_validate(candidate)
    completion = response_completion(finish_reason='tool_calls')
    completion.choices[0].message.content = None
    completion.choices[0].message.tool_calls = [ChatCompletionMessageFunctionToolCall(
        id=f'tool-{index}', type='function', function={'name': name, 'arguments': json.dumps(candidate)},
    ) for index, name in enumerate(tool_names)]
    error = InstructorRetryException(
        'private provider message', last_completion=completion, n_attempts=1, total_usage=completion.usage,
        failed_attempts=[FailedAttempt(1, invalid.value, completion)],
    )
    sdk = ReviewedSdk()
    sdk.failures = {task: ['length', error, error]}
    result, sdk, ledger, checkpoints = run_reviewed(sdk)

    assert sdk.attempts[task] == 3
    assert len([row for row in ledger.events if row['task'] == task and row['status'] == 'failed']) == 3
    visual = next(row for row in result.report['unified_report']['sections'] if row['key'] == 'visual')
    assert visual['status'] == 'failed'
    assert visual['diagnostics']['failure_kind'] == 'schema_invalid'
    issues = result.report['content_analysis']['module_status']['visual']['validation']['issues']
    assert 'c.0.d:less_than_equal' in issues
    if len(tool_names) == 1 and tool_names[0] == response_model.__name__:
        failed = checkpoints[-1]['failed_modules']['visual']
        assert failed['candidate'] == candidate
        assert 'compact_dimension_index' in failed['validation']['issues']
    else:
        assert 'visual' not in checkpoints[-1].get('failed_modules', {})
    assert 'private-model-candidate' not in json.dumps(result.report)


def test_cached_pending_is_retained_and_module_retry_does_not_pay_for_canonical():
    first, _sdk, _ledger, cp = run_reviewed(ReviewedSdk(pending={2}), legacy=True)
    second, sdk, ledger, _cp = run_reviewed(checkpoint=cp[-1], targets=['visual'])
    assert sdk.calls == [] and ledger.events == []
    assert second.report['unified_report']['canonical']['status'] == 'needs_review'
    assert second.report['unified_report']['status'] == first.report['unified_report']['status']


def test_manual_confirmed_source_skips_paid_review():
    result, sdk, _ledger, _cp = run_reviewed(source={'manual_transcript': {'confirmed': True}})
    assert not any(row['task'].startswith('canonical_') for row in sdk.calls)
    assert result.report['unified_report']['canonical']['status'] == 'completed'


def test_actual_sdk_constructor_enables_v12_while_legacy_injection_is_opt_in():
    sdk = ReviewedSdk()
    with patch('openai.OpenAI', return_value=object()), patch('instructor.from_openai', return_value=sdk):
        analyzer = InstructorStructureAnalyzer(api_key='synthetic', base_url='https://synthetic.invalid',
            model='synthetic', provider='minimax')
    assert analyzer.generate_reviewed_report is True
    result = analyzer.analyze(ClaimedJob('job', 'org', 'project', 'video', 'upload', 'analyzing', 84, 1, {}), *inputs())
    assert result.schema_version == 'analysis.v12'


def test_targeted_sentence_repair_uses_one_review_request_and_reuses_visual_success():
    _first, _sdk, _ledger, checkpoints = run_reviewed(ReviewedSdk(pending={2}), legacy=True)
    result, sdk, _ledger, _cp = run_reviewed(ReviewedSdk(repair=True), checkpoint=checkpoints[-1],
        retry_ids=['transcript:0002'], targets=['canonical'])
    reviews = [row for row in sdk.calls if row['task'].startswith('canonical_')]
    assert len(reviews) == 1 and reviews[0]['task'] == 'canonical_repair'
    assert [row['s'] for row in payload_of(reviews[0])['segments']] == [2]
    assert not any(row['task'] == 'content_classification:visual' for row in sdk.calls)
    assert result.report['unified_report']['canonical']['status'] == 'needs_review'  # No new evidence cannot clear a doubt.
    assert result.report['unified_report']['status'] == 'complete'
    assert next(row for row in result.report['unified_report']['sections'] if row['key'] == 'visual')['diagnostics']['reused'] is True


def test_targeted_historical_v11_module_retry_keeps_its_verified_script_and_modules():
    from test_unified_analysis import run_unified
    _old, _sdk, _ledger, checkpoints, *_rest = run_unified(sdk=OfflineSdk(failures={'content_classification:visual': ['timeout']}))
    sdk = OfflineSdk()
    analyzer = InstructorStructureAnalyzer(api_key='', base_url='https://synthetic.invalid', model='MiniMax-M3.1-Flash',
        provider='minimax', client=sdk, report_model=LegacyResponse, generate_content_features=True,
        generate_unified_report=True, generate_reviewed_report=True)
    job = ClaimedJob('legacy-target', 'org', 'project', 'video', 'upload', 'analyzing', 84, 1, {}, analysis_profile='max',
        checkpoint={'unified_progress': checkpoints[-1], 'retry_module_keys': ['visual']})
    result = analyzer.analyze(job, *inputs())
    assert result.schema_version == 'analysis.v11'
    assert result.report['unified_report']['canonical']['status'] == 'completed'
    assert result.report['unified_report']['status'] == 'complete'
    assert [row['task'] for row in sdk.calls] == ['content_classification:visual', 'content_classification:synthesis']


def test_editor_and_content_requests_use_separate_source_evidence_roles():
    _result, sdk, _ledger, _cp = run_reviewed(ReviewedSdk(pending={2}), legacy=True)
    editor = [row['messages'][0]['content'] for row in sdk.calls if row['task'].startswith('canonical_')]
    content = [row['messages'][0]['content'] for row in sdk.calls if row['task'].startswith('content_classification:')]
    assert editor and content
    assert all('转写校对员' in text and '不要求OCR' in text for text in editor)
    assert all('待核对口播不在可用文字证据内' not in text for text in editor)
    assert all('待核对口播不在可用文字证据内' in text for text in content)
