# Council

This is a fork of PandaCode: [github.com/aicodeking/pandacode](https://github.com/aicodeking/pandacode). It brings PandaCode's Council feature to Claude Code as a plugin. It is not affiliated with or endorsed by PandaCode.

Independent reviewers check Claude's work, list what they find by severity, and score it out of 10. Claude fixes the blocker and major findings and convenes fresh reviewers until a round passes, the review stops improving, or the round limit stops it.

## Install

In a Claude Code terminal session:

```
/plugin install council --marketplace qosss/claude-council
```

Answer `y` to add the marketplace, then pick a scope (user is the default).

From a shell:

```
claude plugin install council --marketplace qosss/claude-council
```

In the Claude desktop app, click **+** next to the prompt box, then **Plugins**. Choose **Add marketplace**, enter `qosss/claude-council`, then choose **Add plugin**.

Install Council from one place only. Two copies, such as one from this repository and one from an organization's plugin library, would both add `/council` and the reviewer agent.

## Before you turn it on

- **Defaults:** at most 5 rounds, and Claude chooses how many reviewers to use (at least 2). The target, 8.0, applies only to a report that lists no findings.
- **Cost:**
  - Each round seats 2 to 8 lenses, one reviewer subagent each.
  - When a reviewer ends without a score, Council asks Claude to seat a fresh one for that lens. If the fresh one fails too, Claude stops and asks you.
  - A lens never gets more than 3 reviewers in a round. After the third failure, the round cannot complete: Claude finishes and tells you which lenses have no score.
  - In the last round the limit allows, Council asks for no replacement: Claude finishes and names the lenses with no score.
  - Council encourages Claude to give reviewers different models, which can cost more than your default model.
  - The pane shows each round's tokens (cache reads left out), and the reviewers' estimated cost for the review and the session. Claude's own work is not in those figures.
  - Accepting the scores, turning Council off, or a new round opening stops the reviewers still running. A reviewer whose stop is refused, for example by a permission rule, runs on, but its score no longer counts.
- **Reviewers are not sandboxed.**
  - They don't get the Edit, Write, NotebookEdit, MultiEdit or Agent tools, and they are told not to change anything.
  - They keep the other tools, including shell commands and MCP tools, and use them to run tests and inspect the work.
  - They run under your session's permission mode. In the default mode their commands can bring permission prompts. In auto or bypass mode those commands run without asking you.

## How a review works

1. Before Claude ends a turn in which files in the work changed, it sends out at least two `council:reviewer` subagents at once. Each reviewer has its own lens, such as correctness, security or UX.
2. Each reviewer ends its report with a findings list. Every finding has a severity:
   - **blocker:** wrong results, lost or corrupted data, a security hole, or a crash on a main path
   - **major:** wrong behaviour in a realistic case people will hit, or a regression
   - **minor:** an edge case unlikely in practice, or rough clarity or UX
   - **nit:** style, naming or wording

   Its score follows the worst finding still open: any blocker 0-4, any major 5-6.9, minors only 7-8.9, nits only 9-9.9, nothing open 10. Problems that existed before the change are reported apart and do not count.

   A list Council cannot read, or one with no blocker or major under a score below 7, is not trusted: that report is then held to the target instead, as a report with no list is.
3. **A round passes when no reviewer reports an open blocker or major.** A passing round ends the review. Minors and nits are reported but don't hold Claude back.
4. After a round that does not pass, Claude fixes the blocker and major findings, adds a test for each fix so a later change cannot quietly undo it, and convenes fresh reviewers with the same lenses.
5. A later reviewer is told the earlier findings of its lens, never the scores. It checks those first (fixed, still open, or worse), then looks for new problems the change introduced.
6. Claude may decline a finding it should not fix (out of scope, not worth its cost, or a decision for you) with the `mcp__council__decline` tool and a reason. After a round that failed, a decline counts as an answer, like a fix: a fresh round may sit. Elsewhere (after a pass, at a plateau, at the limit) it is only noted. Later reviewers are told, as a quoted note, not to raise it again unless it gets worse. Only the main conversation can decline, never a reviewer. Declined findings are listed in the pane, a passing round shows how many, and Claude lists them in its final message.
7. A finish gate checks all this when Claude stops. If work is left, the gate brings Claude back with what remains.

### When a review stops

- **It stops improving.** When the latest complete round fails and is no better than the round two before it (the lowest score up by less than 0.5, and no fewer open blockers and majors), Council stops: Claude makes no more changes for it and asks you. So it takes at least three complete rounds. It is measured on the lenses that fail; a lens that passes holds nothing back. Press **Keep going** or run `/council continue` and it goes on, counting plateaus again from there. A finding Claude declined while it was stopped then counts as an answer. A reply in words is answered, but it opens no new round, since it may well be "stop". Council doesn't raise the plateau again on your later messages, and new work joins the stopped review until you keep going, accept the scores, or start a new review.
- **It reaches the round limit.** Claude makes no more changes, finishes, and says which findings are still open. The limit covers the whole task: your next message, even "keep going", does not start a new review. Press **New review** or run `/council reset` for a fresh one, or press **Raise limit** to continue the stopped review.
- **You accept the scores.** Press **Accept and finish**, or run `/council accept`. Your next request is reviewed again.

A new request starts a new review once the last one passed, was accepted, or has nothing left to do. A message sent while a review still has work left, such as "keep going" after Claude stops to ask you, continues it. `/clear` and resuming a conversation also start a new review. Changing the target or reviewer count after a review passed starts a new one: the work that passed is not reviewed again.

### What counts as a change

- In a git repository, Council takes a commit of the working copy as the review begins (`git stash create`, which touches no branch, index or file), so earlier uncommitted work is not part of the change. It then compares each changed or new file's content with that, so files changed by any means count, a shell command's included, while staging or committing changes nothing. Reviewers are told to judge that diff.
- A change in git counts only if Claude ran a tool that can change files since Council last looked: a shell command, an edit, an MCP tool, or an agent Claude launched (its tools included).
- What Council's own reviewers' runs leave behind, such as test reports, is taken in as each reviewer finishes and does not make a round out of date. Files a test run of Claude's leaves untracked and not ignored do count.
- While a command of Claude's is still running, Council never takes the working copy as settled, so a change it makes counts once it ends.
- Untracked files that were there, unchanged, when the review began are listed to reviewers as not part of the change. One that changes during the review becomes part of it.
- If git cannot look (it fails, or times out on a very large untracked tree), Council says so once in the debug log, and edits made with the write tools still count.
- Submodules and nested repositories count by name and status, not content.
- Council's git commands take no optional index lock, so a commit Claude runs at the same time is not blocked.
- Outside git, or in a repository with no commit yet, edits made with the Edit, Write, NotebookEdit and MultiEdit tools count.
- A file written to a temp or scratchpad folder outside the session's folder does not count.

## Using it

Council starts off in new sessions. Turn it on for the current session with `/council on`. If Claude is working at that moment, Council reviews every uncommitted change since the last commit, so this request's edits are included. Otherwise it reviews changes from your next message on.

`/council new on` turns Council on in every new session, including headless runs such as `claude -p` and scheduled tasks.

A row above the prompt is always there, even with Council off, in a terminal, the desktop app and the mobile app (VS Code has no such row). An open question from Claude Code takes its place for a while, and you can collapse it. It shows Council's state and a **Council…** button that opens the Council pane, as `/council` does.
- Once files change, the row also shows a button to accept the scores or skip the review.
- During a review it shows each lens's score and how many blockers and majors it left open.
- When Claude stops to ask you what to do, it also shows a button to go on, and at the round limit a **New review** button.

The pane shows:

- a scorecard with a row for each reviewer's lens and whether it passes. In the desktop app, VS Code and the mobile app it is a chart that also marks each lens's earlier scores. In a terminal it is a text bar of each lens's latest score. The target is drawn only where a report listed no findings.
- the latest round's open blockers and majors, each with its lens and what it is
- every round so far, with its lowest score, its open blockers and majors, and its tokens
- the findings Claude declined, with its reasons
- what this review and this session spent: rounds, tokens and an estimated cost
- a warning once a lens has sat 10 rounds in the session
- the settings
- buttons for what can happen next:
  - **Keep going** after the review stopped improving, or **Keep fixing**, **Convene reviewers**, **Seat the missing reviewers** or **Review again** when Claude has stopped to ask you
  - **Accept and finish**, or **Skip review and finish** before any reviewer has scored
  - **Lower target to …**, when only reports with no findings list scored below the target
  - **Raise limit to … rounds** and **New review**, once the round limit stops the review

Lower target and Raise limit apply to the current session only.

| Command | What it does |
| --- | --- |
| `/council` | Opens the Council pane. |
| `/council on`, `/council off` | Turns Council on or off for this session. |
| `/council target 8.5` | Sets the score a report with no findings list must reach (1-10). |
| `/council rounds 5` | Sets how many rounds a review may use, for the whole task (1-100). |
| `/council reviewers 3` | Sets the reviewers per round (2-8). `/council reviewers auto` lets Claude choose. |
| `/council accept` | Accepts the current scores so Claude can finish. |
| `/council continue` | Goes on after the review stopped improving, or answers any other question Claude stopped on, as its button does. At the round limit it points to Raise limit or `/council reset` instead. |
| `/council reset` | Starts a new review, with a fresh round limit. |
| `/council new on`, `/council new off` | Starts new sessions with Council on or off. |
| `/council status` | Shows the current round, its open findings, declined findings and the reviewers' spend. |

Changing the target, rounds or reviewers with a command, or in the pane's settings, saves the value as your default for later sessions.

## License

PandaCode License (MIT License with an attribution requirement). See [LICENSE](LICENSE).

Parts of this plugin, chiefly `hooks/logic.ts`, are derived from PandaCode, © 2026 PandaCode contributors. The changes made for Claude Code are released under the same license.
