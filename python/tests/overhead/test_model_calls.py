# SPDX-License-Identifier: Apache-2.0

"""The CPU budget is per model call, and a call of an agent workload makes more than one (a round of its loop: the
model asks for a tool, then answers). The side without injection sends its mock nothing but its model requests, so the
harness divides by what that mock served in the measured calls."""

from __future__ import annotations

import pytest

import harness


def test_the_model_calls_of_the_measured_calls_are_what_the_mock_served_in_them():
    assert harness.model_calls_of(before=100, after=400, calls=300, combo="python3.12-uvicorn") == 300
    assert harness.model_calls_of(before=200, after=800, calls=300, combo="python3.12-uvicorn-agno") == 600


def test_fewer_model_requests_than_calls_is_an_error_not_a_smaller_divisor():
    with pytest.raises(AssertionError, match="299 model requests for 300 calls"):
        harness.model_calls_of(before=100, after=399, calls=300, combo="python3.12-uvicorn")
