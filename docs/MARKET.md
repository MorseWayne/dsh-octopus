![DSH Octopus. One chat. A team of coding agents. Codex, Antigravity, and OpenCode.](images/market-hero.en.svg)

## One expired session, three token refreshes?

> When a session expires, refresh the token only once, even if several requests fail together. Start with a read-only investigation. Then have one agent fix the request logic while another adds a regression test. Summarize the changes for my review.

![Two agents work in separate Git worktrees, one on the fix and one on the regression test. You review both diffs and decide what to merge.](images/market-workflow.en.svg)

## Keep parallel work on track

- **Preview the assignment.** See which agent Octopus would pick and why others didn’t qualify, without calling a model.
- **Spot an edge case?** Where supported, steer an agent mid-task or ask it to follow up on an inline comment like “If the refresh fails, don’t leave other requests hanging.”
- **Decide what to merge.** Choose **Isolated branch (Worktree)** for separate Git worktrees. Review diffs in **Workbench**, then select the worktrees to merge and the local target branch.

## Set up your team

Manage multiple accounts and check your remaining Antigravity (AGY) quota. AGY can power your main chat or take on delegated tasks. Connect OpenCode and other compatible agents through **Generic ACP Agents**.

See which tools get used and how often calls succeed or fail. Changing what the coordinator sees doesn’t change permissions. Grant agents access to shared tools separately.

## Get started in three steps

1. Install and enable the plugin in the DSH Plugin Market. Restart DSH and refresh the page if prompted.
2. Open a project. In **Dispatch Center → Agents & accounts**, enable at least one configured agent, then click **Save changes → Refresh detection**.
3. In **Work style**, choose a mode for new chats. **Standard** delegates only when you ask. **Octopus Coordinator** breaks down your goal, tracks progress, and reviews the results.

In a new chat, start with `/octo preview scout` to preview a read-only investigation.

Requires Linux (use WSL2 on Windows), Node.js 24.22.3–24.x or ≥26.13.1, and DSH 0.4.1-alpha.1.

Delegated tasks may send instructions and code to your chosen provider and incur charges. Review any unmerged worktrees before disabling the plugin.

[Read the full technical guide](https://github.com/MorseWayne/dsh-octopus/blob/main/docs/DETAIL.md)
