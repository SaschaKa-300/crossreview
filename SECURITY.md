# Security

Agent Workbench runs shells and agent CLIs on your machine. It is meant for one person on their own computer.

- The server binds to `127.0.0.1` only and refuses requests whose `Host` or `Origin` is not its own page, so other
  websites (including DNS-rebinding tricks) cannot drive your terminals. Mutating requests also need a custom header
  that browsers won't send cross-site without a preflight.
- Don't expose the port through a tunnel, reverse proxy or `0.0.0.0` binding.
- Configuration, threads and terminal transcripts live in `~/.agent-workbench/`. Transcripts contain whatever your
  agents printed, so treat that folder like your shell history.

Please report vulnerabilities privately through GitHub's "Report a vulnerability" button on the repository.
