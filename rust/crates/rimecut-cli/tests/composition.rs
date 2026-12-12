//! Downstream hosts must reuse public dispatch rather than copy command handlers.
use clap::Parser;
use rimecut_cli::{run, Cli, Command};

#[test]
fn downstream_host_can_parse_and_execute_public_commands() {
    let cli = Cli::try_parse_from(["rimecut-cli", "methods"]).expect("public command");
    assert!(matches!(cli.command, Command::Methods));
    run(cli.command).expect("public method discovery");
}

#[test]
fn downstream_host_retains_public_argument_validation() {
    assert!(Cli::try_parse_from(["rimecut-cli", "inspect"]).is_err());
    assert!(Cli::try_parse_from(["rimecut-cli", "unknown"]).is_err());
}
