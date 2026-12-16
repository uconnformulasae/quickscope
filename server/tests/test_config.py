import pytest

from quickscope_server.config import ConfigError, Settings, load_settings

REQUIRED = {
    "DATABASE_URL": "postgresql+psycopg://u:p@h/db",
    "S3_BUCKET": "blobs",
    "S3_ACCESS_KEY": "ak",
    "S3_SECRET_KEY": "sk",
}


def test_load_settings_reads_env():
    s = load_settings({**REQUIRED, "S3_ENDPOINT_URL": "https://r2.example", "S3_REGION": "weur",
                       "MIN_CLIENT_VERSION": "1.2.0"})
    assert isinstance(s, Settings)
    assert (s.database_url, s.s3_bucket) == (REQUIRED["DATABASE_URL"], "blobs")
    assert (s.s3_endpoint_url, s.s3_region, s.min_client_version) == ("https://r2.example", "weur", "1.2.0")


def test_defaults():
    s = load_settings(REQUIRED)
    assert s.max_blob_bytes == 256 * 1024 * 1024
    assert s.token_ttl_days == 90
    assert s.min_client_version == "0.0.0"
    assert s.s3_endpoint_url is None and s.s3_region == "auto" and s.upload_tmp_dir is None
    assert s.server_version
    assert s.cas_server_url == "https://login.uconn.edu/cas"


@pytest.mark.parametrize("name", sorted(REQUIRED))
def test_missing_required_names_the_variable(name):
    env = {k: v for k, v in REQUIRED.items() if k != name}
    with pytest.raises(ConfigError, match=name):
        load_settings(env)


def test_upload_tmp_dir_is_configurable():
    assert load_settings({**REQUIRED, "UPLOAD_TMP_DIR": "/var/tmp/qs"}).upload_tmp_dir == "/var/tmp/qs"


def test_blank_required_value_counts_as_missing():
    with pytest.raises(ConfigError, match="S3_BUCKET"):
        load_settings({**REQUIRED, "S3_BUCKET": "  "})


def test_the_cas_address_is_configurable_and_loses_a_trailing_slash():
    assert load_settings({**REQUIRED, "CAS_SERVER_URL": "https://cas.example.edu/cas/"}).cas_server_url == "https://cas.example.edu/cas"


@pytest.mark.parametrize("bad", ["http://login.uconn.edu/cas", "login.uconn.edu/cas", "ftp://x/cas"])
def test_the_cas_address_must_be_https(bad):
    with pytest.raises(ConfigError, match="CAS_SERVER_URL"):
        load_settings({**REQUIRED, "CAS_SERVER_URL": bad})


@pytest.mark.parametrize("name,value", [("MAX_BLOB_BYTES", "lots"), ("TOKEN_TTL_DAYS", "0"), ("MAX_BLOB_BYTES", "-5")])
def test_bad_numbers_name_the_variable(name, value):
    with pytest.raises(ConfigError, match=name):
        load_settings({**REQUIRED, name: value})


def test_settings_are_frozen():
    s = load_settings(REQUIRED)
    with pytest.raises(Exception):
        s.s3_bucket = "other"  # type: ignore[misc]
