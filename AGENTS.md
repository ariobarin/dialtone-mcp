# Operator Agent Instructions

- **Setting up Operator for a user?** Follow [docs/agent-setup.md](docs/agent-setup.md) step by step. Never ask the user to paste API keys or auth tokens into chat, never print `.env` or `.dev.vars`, and never place a live phone call without explicit user confirmation.
- **Developing or testing Operator?** Run `npm run typecheck`, `npm run build`, and `npm test`. See [docs/architecture.md](docs/architecture.md) for the call state machine and runtime layout.
