#
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: Apache-2.0
#


import pytest
from fastapi.testclient import TestClient

from portal_api.init import metrics
from portal_api.main import app


@pytest.fixture(autouse=True)
def isolate_metrics():
    metrics.clear_metrics()
    yield
    metrics.clear_metrics()


def test_portal_root_denies_access_without_credentials():
    response = TestClient(app).get("/")

    assert response.status_code == 403


@pytest.mark.parametrize("path", ["/echo?message=example", "/docs", "/redoc", "/openapi.json"])
def test_portal_does_not_serve_sample_or_documentation_routes(path):
    assert TestClient(app).get(path).status_code == 404
