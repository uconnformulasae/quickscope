import base64
import json

import httpx

from quickscope_server.github import HttpGitHubClient


def client_with(handler, settings):
    return HttpGitHubClient(settings, httpx.Client(transport=httpx.MockTransport(handler)))


def test_token_belongs_to_app_checks_with_the_app_credentials(settings):
    seen = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["url"], seen["auth"], seen["body"] = str(request.url), request.headers["authorization"], json.loads(request.content)
        return httpx.Response(200, json={"user": {"login": "pat"}})

    assert client_with(handler, settings).token_belongs_to_app("gho_abc") is True
    assert seen["url"] == "https://api.github.com/applications/test-client-id/token"
    assert seen["auth"] == "Basic " + base64.b64encode(b"test-client-id:test-client-secret").decode()
    assert seen["body"] == {"access_token": "gho_abc"}


def test_token_from_another_app_is_not_ours(settings):
    assert client_with(lambda r: httpx.Response(404), settings).token_belongs_to_app("gho_x") is False


def test_get_login(settings):
    def handler(request):
        assert request.url.path == "/user" and request.headers["authorization"] == "Bearer gho_abc"
        return httpx.Response(200, json={"login": "Pat-Rivera"})

    assert client_with(handler, settings).get_login("gho_abc") == "Pat-Rivera"


def test_org_membership_active_pending_and_absent(settings):
    def handler(state):
        def inner(request):
            assert request.url.path == "/user/memberships/orgs/uconnformulasae"
            return httpx.Response(200, json={"state": state}) if state else httpx.Response(404)
        return inner

    assert client_with(handler("active"), settings).is_org_member("t", "pat", "uconnformulasae") is True
    assert client_with(handler("pending"), settings).is_org_member("t", "pat", "uconnformulasae") is False
    assert client_with(handler(None), settings).is_org_member("t", "pat", "uconnformulasae") is False
