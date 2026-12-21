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
5. **In git, Council never reviews identical code twice.** A fresh round needs a real change. In git, that means files whose content differs from what the last round reviewed. Outside git, it means an edit made with the Edit, Write, NotebookEdit or MultiEdit tools. Until then Council refuses to seat reviewers for a new round, and the finish gate (step 9) asks Claude to fix or decline first. Before round 1 the same holds: in git, an edit undone or a file written with what it held asks for no council.
6. A later reviewer reviews only what changed since its lens last reported, and the code that change reaches (what calls it, what it calls, data and state it shares). Claude tells each reviewer everything it changed since then. In git, Council also lists up to 30 of the changed files, each with a command that shows its change: `git diff <old> <new>` between the two rounds' contents where both were kept (untracked files included), otherwise a diff against the earlier round's commit. Past 30 files it points to `git diff --stat` and `git status --short`. It lists nothing past 500 changed files, or if the plugin reloaded during the review; reviewers then go by Claude's account, with a `git diff --stat` command where Council has the earlier round's commit. A problem the reviewer notices in code the earlier round already reviewed, and that the change does not reach, goes under "Outside this round" and does not count.
7. A later reviewer is also told the earlier findings of its lens, never the scores. It checks those first (fixed, still open, or worse), then looks for new problems this round's change introduced.
8. Claude may decline a finding it should not fix (out of scope, not worth its cost, or a decision for you) with the `mcp__council__decline` tool and a reason. A declined blocker or major no longer holds its round back. Once every one still open is declined, and every report with no findings list reaches the target, the round passes as it stands, with no fresh round (unless files changed after it started). Council matches the decline to the latest round's findings in the same words; failing that, to the one finding that quotes it or that it quotes. It tells Claude which findings it settled. A leading severity tag (`[minor] ...`) settles only findings of that severity or less. If several findings match only loosely, or the same words appear at two severities with no tag, it settles none, records nothing, and lists them, so Claude can decline each in the reviewer's words; a decline that matches nothing lists the round's open findings. A report of the same round that arrives later is matched too, but never on a finding graver than the one the decline first settled (a decline that settled nothing covers up to a major, word for word only), so a decline never quietly clears a graver finding. Declining only some of what is open never ends a plateau: the plateau still counts declined findings. Later reviewers are told, as a quoted note, not to raise it again unless it gets worse. Only the main conversation can decline, never a reviewer. Declined findings are listed in the pane, a passing round shows how many, and Claude lists them in its final message.
9. A finish gate checks all this when Claude stops. If work is left, the gate brings Claude back with what remains.

### When a review stops

- **It stops improving.** When the latest complete round fails and is no better than the round two before it (the lowest score up by less than 0.5, and no fewer open blockers and majors), Council stops: Claude makes no more changes for it and asks you. So it takes at least three complete rounds. It is measured on the lenses that fail; a lens that passes holds nothing back. Press **Keep going** or run `/council continue` and it goes on, counting plateaus again from there. Going on changes no file, so the next round still needs a real change first. A reply in words is answered, but it opens no new round, since it may well be "stop". Council doesn't raise the plateau again on your later messages, and new work joins the stopped review until you keep going, accept the scores, or start a new review.
- **It reaches the round limit.** Claude makes no more changes, finishes, and says which findings are still open. The limit covers the whole task: your next message, even "keep going", does not start a new review. Press **New review** or run `/council reset` for a fresh one, or press **Raise limit** to continue the stopped review.
- **You accept the scores.** Press **Accept and finish**, or run `/council accept`. Your next request is reviewed again.

A new request starts a new review once the last one passed, was accepted, or has nothing left to do. A message sent while a review still has work left, such as "keep going" after Claude stops to ask you, continues it. `/clear` and resuming a conversation also start a new review. Changing the target or reviewer count after a review passed starts a new one: the work that passed is not reviewed again.

### What counts as a change

- In a git repository, Council takes a commit of the working copy as the review begins (`git stash create`, which touches no branch, index or file), so earlier uncommitted work is not part of the change. It then compares each changed or new file's content with that, so files changed by any means count, a shell command's included, while staging or committing changes nothing. Round-1 reviewers are told to judge that diff; later rounds review only what changed since, as above.
- A change in git counts only if Claude ran a tool that can change files since Council last looked: a shell command, an edit, an MCP tool, or an agent Claude launched (its tools included).
- In git, a round is out of date only while the files differ from what it reviewed. An edit Claude undoes, or a file written with what it already held, is no change, so no fresh round reviews the same code. Each round keeps a commit of the working copy it reviewed and the content of each changed file, up to 500 files, so the next round can list what changed since.
- A decline, **Keep going** and **Raise limit** change no file, so none of them opens a round.
- An edit made with the write tools to a file Council's git look cannot see (an ignored file, a file outside the repository, or one inside a nested repository or submodule) counts by time, as outside git.
- As each round opens, Council keeps a commit of the working copy (`git stash create`) and writes each changed file's content into git's object store (`git hash-object -w`), untracked files included, so the next round's commands work. These are unreferenced objects that git's own cleanup removes in time; no branch, index or file is touched.
- What Council's own reviewers' runs leave behind, such as test reports, is taken in as each reviewer finishes and does not make a round out of date; removing it later doesn't either. A change that Claude's tools didn't make and no reviewer's run left behind, such as your own edit, is never taken in as reviewed: once Claude edits a file, the round is out of date. While reviewers run, what they left so far is taken in before each command of Claude's starts. Files a test run of Claude's leaves untracked and not ignored do count.
- While a command of Claude's is still running, Council never takes the working copy as settled, so a change it makes counts once it ends.
- Untracked files that were there, unchanged, when the review began are listed to reviewers as not part of the change. One that changes during the review becomes part of it.
- If git cannot look (it fails, or times out on a very large untracked tree), Council says so once in the debug log, and edits made with the write tools still count.
- Submodules and nested repositories count by name and status, not content.
- Council's git commands take no optional index lock, so a commit Claude runs at the same time is not blocked.
- Outside git, or in a repository with no commit yet, edits made with the Edit, Write, NotebookEdit and MultiEdit tools count, even one that is later undone: Council cannot compare content there.
- A file written to a temp or scratchpad folder, or to Claude's own notes (memory, plans and todos under a `.claude` folder) outside the repository, does not count unless it is in the session's folder. Skills, agents, commands and `CLAUDE.md` do count.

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
- the plugin's version, in the top right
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
