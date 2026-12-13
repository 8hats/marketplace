# agent-desk-setup

Add a read-only Agent Desk with source-linked answers and llms.txt discovery.

## Install

Run the line for your client to install from the [8Hats marketplace](https://github.com/8hats/marketplace).

```sh
claude plugin install agent-desk-setup --marketplace 8hats/marketplace
codex plugin marketplace add 8hats/marketplace && codex plugin add agent-desk-setup@8hats
npx skills add 8hats/marketplace --skill agent-desk-setup
```

Start a fresh session and ask your agent to use `agent-desk-setup`. The skill itself uses instructions and requires no connector or API key.
