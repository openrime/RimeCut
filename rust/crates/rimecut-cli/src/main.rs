//! Public executable; command ownership and dispatch live in the reusable library.
use clap::Parser;
use rimecut_cli::{run, Cli};

fn main() {
    if let Err(error) = run(Cli::parse().command) {
        eprintln!("{error}");
        std::process::exit(error.exit_code());
    }
}
