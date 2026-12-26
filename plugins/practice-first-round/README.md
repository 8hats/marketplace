# Practice Coach: First Round

You know how to ask an AI agent for work. This is a place to practise it.

The skill gives you one small situation at a time. You write what you would say to the AI agent. The coach tells you what worked, what is missing, and what a good answer from the AI agent looks like.

The six exercises:
1. Treat it like a capable new colleague
2. Let it ask you first
3. Agree on the result and the limits before starting
4. Look at the evidence before accepting
5. Say exactly what is wrong
6. Let trust grow

All people, projects and figures in the exercises are invented. Your answers stay in your normal chat, under the terms you already have with your AI provider.

This is the first round only. It does not look at your past work and does not track your progress.

Free and open source, MIT licence. Made by 8Hats Lab.

## How to start

Open Terminal on Mac or Linux, or PowerShell on Windows. Copy the line for the program you use, paste it and press Enter.

**Claude Code**

```sh
claude plugin install practice-first-round --marketplace 8hats/marketplace
```

If the command fails, install or update Claude Code so you can run `claude` in your terminal, then try again.

**Codex**

Run the two lines one at a time. If you already added the 8Hats marketplace, use just the second line.

```sh
codex plugin marketplace add 8hats/marketplace
codex plugin add practice-first-round@8hats
```

Start a fresh chat and ask for Practice Coach by name.

Try either request:

- Start the first practice round.
- Give me the exercise about checking evidence.

Reply as if you were talking to the AI agent in the exercise. You can ask for a hint, try again, skip an exercise or stop. The coach replies in your language. Use made-up details.

During practice, the coach is instructed to work only in the chat. It is told to leave your files alone, run no programs and send no messages on your behalf.
