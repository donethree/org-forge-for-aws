from types import SimpleNamespace

from portal_api.authorizer import handler


def test_rest_token_authorizer_explicitly_denies_the_requested_method():
    method_arn = "arn:aws:execute-api:us-east-1:000000000000:example/dev/GET/"
    event = {
        "type": "TOKEN",
        "authorizationToken": "Bearer example",
        "methodArn": method_arn,
    }
    context = SimpleNamespace(
        function_name="portal-api-authorizer",
        invoked_function_arn="arn:aws:lambda:us-east-1:000000000000:function:portal-api-authorizer",
        memory_limit_in_mb=128,
        aws_request_id="test-request",
    )

    result = handler(event, context)

    assert result["policyDocument"]["Statement"] == [
        {"Action": "execute-api:Invoke", "Effect": "Deny", "Resource": method_arn}
    ]
