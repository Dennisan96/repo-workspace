use super::*;

#[test]
fn launcher_scopes_artifact_tools_to_the_session_and_run() {
    for kind in [ProviderKind::Codex, ProviderKind::Claude] {
        let provider = Provider::new(
            kind,
            PathBuf::from("/repo"),
            Some("existing".into()),
            Value::Null,
        )
        .unwrap();
        let cmd = provider.launch(
            Path::new("/harness"),
            Path::new("/app"),
            Path::new("/data/db"),
            "session",
            "run",
        );
        let args: Vec<_> = cmd.get_args().map(|arg| arg.to_str().unwrap()).collect();
        assert_eq!(cmd.get_current_dir(), Some(Path::new("/repo")));
        let expected = json!([
            "--artifact-mcp",
            "/data/db",
            kind.as_str(),
            "session",
            "run"
        ]);
        match kind {
            ProviderKind::Codex => {
                assert_eq!(args[0], "app-server");
                assert!(args.contains(
                    &format!("mcp_servers.workspace_artifacts.args={expected}").as_str()
                ));
            }
            ProviderKind::Claude => {
                let args_at = args.iter().position(|arg| *arg == "--mcp-config").unwrap();
                let config: Value = serde_json::from_str(args[args_at + 1]).unwrap();
                assert_eq!(
                    config["mcpServers"]["workspace_artifacts"]["args"],
                    expected
                );
                assert!(args.windows(2).any(|args| args == ["--resume", "existing"]));
            }
        }
    }
}
