# Security

Crossreview runs shells and agent CLIs on your machine. It is meant for one person on their own computer.

- The server binds to `127.0.0.1` only and refuses requests whose `Host` or `Origin` is not its own page, so other
  websites (including DNS-rebinding tricks) cannot drive your terminals. Mutating requests also need a custom header
  that browsers won't send cross-site without a preflight.
- Don't expose the port through a tunnel, reverse proxy or `0.0.0.0` binding.
- HTML opens with scripts disabled. Use **Run HTML** only with trusted files. Each run uses a separate
  local origin and a sandboxed frame. Page scripts can read supported web and data files in the HTML
  file's directory and subdirectories. Keep sensitive data out of that folder. **Online** also allows
  external HTTPS scripts and requests, which can send data off your computer.
- Scheduled commands run with your user account, even when the browser is closed. Review the command and
  repository before enabling a schedule. Keep credentials out of prompts and command text. The local
  `schedules.json` file contains the schedule definitions and recent output in plain text.
- Configuration, threads and terminal transcripts live in `~/.crossreview/`. Transcripts contain whatever your
  agents printed, so treat that folder like your shell history.

Please report vulnerabilities privately through GitHub's "Report a vulnerability" button on the repository.
