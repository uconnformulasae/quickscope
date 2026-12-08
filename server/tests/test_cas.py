from xml.sax.saxutils import escape

import httpx
import pytest

from quickscope_server.cas import CasUnavailable, HttpCasClient, valid_service
from quickscope_server.config import load_settings

SERVICE = "http://localhost:51234/api/sync/cas/callback?state=" + "a" * 43
OK = "<cas:serviceResponse xmlns:cas='http://www.yale.edu/tp/cas'><cas:authenticationSuccess><cas:user>{}</cas:user></cas:authenticationSuccess></cas:serviceResponse>"
FAIL = "<cas:serviceResponse xmlns:cas='http://www.yale.edu/tp/cas'><cas:authenticationFailure code=\"INVALID_TICKET\">nope</cas:authenticationFailure></cas:serviceResponse>"


def client_with(handler):
    seen = []

    def wrapped(request):
        seen.append(request)
        return handler(request)

    settings = load_settings({"DATABASE_URL": "x", "S3_BUCKET": "x", "S3_ACCESS_KEY": "x", "S3_SECRET_KEY": "x"})
    return HttpCasClient(settings, httpx.Client(transport=httpx.MockTransport(wrapped))), seen


def answer(text, status=200):
    return lambda request: httpx.Response(status, text=text)


# ─── The service address ─────────────────────────────────────────────────────


@pytest.mark.parametrize("url", [
    SERVICE,
    "http://localhost:8000/api/sync/cas/callback?state=" + "A_b-9" * 4,
    "http://localhost:65535/api/sync/cas/callback?state=" + "x" * 16,
    "http://localhost:80/api/sync/cas/callback?state=" + "x" * 64,
])
def test_a_laptops_own_callback_address_is_accepted(url):
    assert valid_service(url)


@pytest.mark.parametrize("url", [
    "",
    "https://localhost:51234/api/sync/cas/callback?state=" + "a" * 43,        # not http
    "http://127.0.0.1:51234/api/sync/cas/callback?state=" + "a" * 43,         # not the name localhost
    "http://localhost/api/sync/cas/callback?state=" + "a" * 43,               # no port
    "http://localhost:51234/other?state=" + "a" * 43,                         # another path
    "http://localhost:51234/api/sync/cas/callback",                           # no state
    "http://localhost:51234/api/sync/cas/callback?state=short",               # state too short
    "http://localhost:51234/api/sync/cas/callback?state=" + "a" * 65,         # state too long
    "http://localhost:51234/api/sync/cas/callback?state=" + "a" * 43 + "&x=1",  # extra parameter
    "http://localhost:51234@evil.example/api/sync/cas/callback?state=" + "a" * 43,
    "http://evil.example/http://localhost:51234/api/sync/cas/callback?state=" + "a" * 43,
    "https://example.com/cb",
    SERVICE + "\n",
    " " + SERVICE,
])
def test_any_other_address_is_refused(url):
    assert not valid_service(url)


# ─── Asking CAS ──────────────────────────────────────────────────────────────


def test_a_good_ticket_gives_the_netid_in_lower_case():
    cas, seen = client_with(answer(OK.format("ABC12345")))
    assert cas.validate("ST-1-abc", SERVICE) == "abc12345"
    req = seen[0]
    assert (req.method, req.url.host, req.url.path) == ("GET", "login.uconn.edu", "/cas/serviceValidate")
    assert dict(req.url.params) == {"service": SERVICE, "ticket": "ST-1-abc"}


def test_a_refused_ticket_gives_none():
    cas, _ = client_with(answer(FAIL))
    assert cas.validate("ST-1-abc", SERVICE) is None


@pytest.mark.parametrize("ticket", ["", "TGT-1-abc", "ST-", "ST-1 2", "ST-1&x=1", "st-1", "ST-" + "a" * 300])
def test_a_ticket_that_cannot_be_one_never_reaches_cas(ticket):
    cas, seen = client_with(answer(OK.format("abc12345")))
    assert cas.validate(ticket, SERVICE) is None
    assert seen == []


@pytest.mark.parametrize("user", ["", "  ", "a", "bad id", "x" * 80, "a/b", "<script>", "abc12345‮"])
def test_a_user_that_is_not_a_netid_is_refused(user):
    cas, _ = client_with(answer(OK.format(escape(user))))
    assert cas.validate("ST-1-abc", SERVICE) is None


@pytest.mark.parametrize("body", [
    "",
    "not xml at all",
    "<html><body>Login</body></html>",
    "<?xml version='1.0'?><!DOCTYPE x [<!ENTITY a 'b'>]><cas:serviceResponse xmlns:cas='http://www.yale.edu/tp/cas'/>",
    "<!DOCTYPE lolz [<!ENTITY lol 'lol'>]>" + OK.format("abc12345"),
    "x" * 200_000,
])
def test_an_unusable_answer_is_cas_unavailable_never_a_sign_in(body):
    cas, _ = client_with(answer(body))
    with pytest.raises(CasUnavailable):
        cas.validate("ST-1-abc", SERVICE)


@pytest.mark.parametrize("status", [500, 502, 503, 404])
def test_an_error_status_is_cas_unavailable(status):
    cas, _ = client_with(answer(OK.format("abc12345"), status))
    with pytest.raises(CasUnavailable):
        cas.validate("ST-1-abc", SERVICE)


def test_no_answer_is_cas_unavailable():
    def boom(request):
        raise httpx.ConnectTimeout("slow")

    cas, _ = client_with(boom)
    with pytest.raises(CasUnavailable):
        cas.validate("ST-1-abc", SERVICE)


def test_a_success_in_the_wrong_namespace_is_not_a_sign_in():
    wrong = "<cas:serviceResponse xmlns:cas='http://evil.example/'><cas:authenticationSuccess><cas:user>abc12345</cas:user></cas:authenticationSuccess></cas:serviceResponse>"
    cas, _ = client_with(answer(wrong))
    with pytest.raises(CasUnavailable):
        cas.validate("ST-1-abc", SERVICE)
