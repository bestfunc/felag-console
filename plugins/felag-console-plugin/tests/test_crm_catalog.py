"""官方 CRM 使用员工 OAuth，不从平台读取共享凭据。"""
import json
from pathlib import Path
from _lib.official_catalog import get_official


def test_crm_connector_contract():
    plugin = get_official("bestfunc-crm")
    assert plugin["cred_keys"] == plugin["secret_keys"] == []
    assert plugin["config_ui"] == "none"
    root = Path(__file__).resolve().parents[3] / "mcp" / plugin["plugin"]
    manifest = json.loads((root / ".claude-plugin/plugin.json").read_text(encoding="utf-8"))
    assert manifest["name"] == plugin["plugin"]
    server = manifest["mcpServers"]["crm"]
    login = manifest["connectorLogin"]["crm"]
    assert server["type"] == "stdio"
    assert server["command"] == login["command"] == "node"
    assert server["env"] == login["env"] == {
        "FELAG_CRM_AUTH_DIR": "${FEISHU_AUTH_DIR}",
        "FELAG_SERVER_BASE": "${FELAG_SERVER_BASE}",
    }
    for argv, action in [(server["args"], "serve"), (login["args"], "login"), (login["loggedInProbe"], "status")]:
        assert argv == ["${CLAUDE_PLUGIN_ROOT}/crm.mjs", action]
    assert (root / "crm.mjs").is_file()
