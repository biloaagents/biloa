# Security

Report vulnerabilities privately through GitHub: open the Security tab of this repository and choose Report a vulnerability. Please do not open a public issue for a security problem.

A useful report names the component (BiloaLock, BiloaRegistry, the SDK, the LP agent, the MCP server, the relay or the Rust core), the version or commit, the steps to reproduce it, and what an attacker gains.

The contracts in `src/` and the code that moves funds in `sdk/`, `lp/`, `mcp/` and `relay/` are in scope, on Elysium mainnet and in the published packages. The contracts have no owner and cannot be upgraded or paused, so a fix ships as a new deployment and a new package release.
