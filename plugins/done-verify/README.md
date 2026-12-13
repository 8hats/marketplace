# done-verify

Define done before multi-step work and verify completion with fresh tool evidence.

## Install

Run the line for your client to install from the [8Hats marketplace](https://github.com/8hats/marketplace).

```sh
claude plugin install done-verify --marketplace 8hats/marketplace
codex plugin marketplace add 8hats/marketplace && codex plugin add done-verify@8hats
npx skills add 8hats/marketplace --skill done-verify
```

Start a fresh session and ask your agent to use `done-verify`. The skill itself uses instructions and requires no connector or API key.
