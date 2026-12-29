use anyhow::{Context, Result};
use clap::{Parser, Subcommand};
use std::path::PathBuf;
use synapse_node::envelope::hash_arguments;
use synapse_node::frp::{build_frpc_config, FrpcConfigInput};
use synapse_node::fs_safe::PathFence;
use synapse_node::matcher::{
    commandline_policy_allows, CommandlineMatchRequest, CommandlinePolicy,
};

#[derive(Parser)]
#[command(name = "synapse-node", version, about = "Synapse device-runtime node CLI")]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Evaluate a CommandlinePolicy JSON against a CommandlineMatchRequest JSON.
    MatchCommand {
        #[arg(long)]
        policy_json: String,
        #[arg(long)]
        request_json: String,
    },
    /// Build a TOML-safe frpc.toml configuration.
    BuildFrpc {
        #[arg(long)]
        server_addr: String,
        #[arg(long)]
        server_port: u16,
        #[arg(long)]
        auth_token: String,
        #[arg(long)]
        registration_token: String,
        #[arg(long)]
        local_port: u16,
        #[arg(long)]
        vhost_host: String,
    },
    /// Read a file within a fenced root directory using O_NOFOLLOW.
    ReadFenced {
        #[arg(long)]
        root: PathBuf,
        #[arg(long)]
        path: PathBuf,
    },
    /// Compute canonical sha256:<hex> argument hash for a JSON string.
    HashArgs {
        #[arg(long)]
        json: String,
    },
}

fn main() -> Result<()> {
    let cli = Cli::parse();
    match cli.command {
        Commands::MatchCommand {
            policy_json,
            request_json,
        } => {
            let policy: CommandlinePolicy =
                serde_json::from_str(&policy_json).context("invalid policy JSON")?;
            let request: CommandlineMatchRequest =
                serde_json::from_str(&request_json).context("invalid request JSON")?;
            let allowed = commandline_policy_allows(&policy, &request).is_some();
            println!("{}", serde_json::json!({ "allowed": allowed }));
        }
        Commands::BuildFrpc {
            server_addr,
            server_port,
            auth_token,
            registration_token,
            local_port,
            vhost_host,
        } => {
            let cfg = build_frpc_config(&FrpcConfigInput {
                server_addr,
                server_port,
                auth_token,
                registration_token,
                local_port,
                vhost_host,
            })?;
            print!("{cfg}");
        }
        Commands::ReadFenced { root, path } => {
            let fence = PathFence::new(&root)?;
            let content = fence.read_to_string(&path)?;
            print!("{content}");
        }
        Commands::HashArgs { json } => {
            let val: serde_json::Value =
                serde_json::from_str(&json).context("invalid JSON arguments")?;
            println!("{}", hash_arguments(&val));
        }
    }
    Ok(())
}
