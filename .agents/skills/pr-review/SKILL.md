---
name: pr-review
description: >
  Review a pull request of this repository through seven lenses — correctness, conventions,
  security, spec consistency, tests, module boundaries, compatibility — and post the result as a
  GitHub review. Use when asked to review a specific PR ("/pr-review", "/pr-review 12",
  "review PR #12", "check this PR before merging").
---

# pr-review

Reviews one pull request of this repository. Each lens is a separate subagent reading its own
checklist, the findings are consolidated and filtered, the operator approves, and then a single
GitHub review is posted.

Two rules hold for every run:

- **The review is always posted with `event: COMMENT`.** Approving and requesting changes are
  human decisions. Never pass `APPROVE` or `REQUEST_CHANGES`.
- **Nothing is posted before the operator approves it.** A false positive published on a public
  repository costs more to walk back than one extra confirmation step.

## Invocation

```
/pr-review           # the PR for the current branch
/pr-review 12        # PR #12
/pr-review <url>     # the PR at that URL
```

---

## Phase 1 — Identify the PR and collect the diff

```bash
REPO=$(gh repo view --json nameWithOwner --jq .nameWithOwner)
gh pr view [<n>] --json number,url,title,body,author,isDraft,baseRefName,headRefName,headRefOid,files,additions,deletions
```

With no argument and no PR for the current branch, stop and say so — do not guess a PR.

Pin the revision under review and read it without touching the working tree, so the review works
for any PR, not only one already checked out:

```bash
gh pr view <n> --json headRefOid --jq .headRefOid          # HEAD_SHA
git fetch origin refs/pull/<n>/head <BASE_BRANCH>
BASE_SHA=$(git merge-base <HEAD_SHA> origin/<BASE_BRANCH>)
git diff <BASE_SHA> <HEAD_SHA>                             # the diff under review
git show <HEAD_SHA>:<path>                                 # a file at the reviewed revision
```

Read whole files, not only the diff. Most false positives in this repository come from judging a
hunk without the function around it.

Collect the per-file patches too — they decide which lines a comment can be anchored to (Phase 6):

```bash
gh api repos/$REPO/pulls/<n>/files --paginate --jq '.[] | {filename, status, patch}'
```

Also read what the PR is *for*: its title and body, the design doc or issue it links to, and
`CLAUDE.md`. A change that is clean but does not do what the PR claims is a finding.

## Phase 2 — Collect prior review state

Required so a re-review does not repost what is already on the PR.

```bash
ME=$(gh api user --jq .login)
gh api repos/$REPO/pulls/<n>/comments --paginate \
  --jq '[.[] | {id, user: .user.login, path, line, body, in_reply_to_id}]'
gh api graphql -f query='
  query($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        reviewThreads(first: 100) {
          nodes { isResolved isOutdated path line comments(first: 1) { nodes { author { login } body } } }
        }
      }
    }
  }' -F owner=<owner> -F repo=<repo> -F number=<n>
```

Keep this for Phase 4. Note that the review still runs against the **whole** PR — only posting is
filtered. In this repository spec, tests, and implementation move together, so reviewing just the
newest commits would miss the integrity of the set.

## Phase 3 — Review, one subagent per lens

Run all seven in parallel, in a single message. Do not specify a model — the runtime decides.

| Lens | Checklist |
|---|---|
| `correctness` | `references/correctness.md` |
| `conventions` | `references/conventions.md` |
| `security` | `references/security.md` |
| `spec-consistency` | `references/spec-consistency.md` |
| `tests` | `references/tests.md` |
| `boundaries` | `references/boundaries.md` |
| `compatibility` | `references/compatibility.md` |

Skip a lens only when the PR provably cannot touch it (for example `compatibility` on a PR that
only edits `docs/`). Say which lenses were skipped in the final report — a silently dropped lens
reads as "reviewed and clean".

Give each subagent:

- the repo slug, PR number, `BASE_SHA`, `HEAD_SHA`, and the list of changed files
- the PR title / body and the stated intent
- the absolute path of its checklist, and the instruction to read it first
- the commands from Phase 1 for reading the diff and files at `HEAD_SHA`
- the output contract below

Each subagent returns findings in this shape and nothing else:

```
lens:       <the lens name>
severity:   blocker | major | minor | nit
confidence: high | medium | low
file:       <repo-relative path>
line:       <line number at HEAD_SHA, chosen from a line that appears in the diff>
title:      <one line>
detail:     <what is wrong and why it matters, quoting the rule, spec section, or code it violates>
suggestion: <the concrete change>
```

Instructions that go to every subagent verbatim:

- **Ground every finding.** Cite the file and line you read, plus the rule (`docs/conventions.md`
  §x), spec section (`docs/specs/*.md` §x), or code path that makes it wrong. A finding you cannot
  ground is not reported.
- **Read before you claim.** Open the whole file and the code it calls. If a concern depends on
  behavior you did not verify, mark it `confidence: low` and phrase it as a question.
- **`line` must be a line you actually saw in the diff** — prefer an added (`+`) line, otherwise a
  context line inside a hunk. If the problem is an *absence* (a missing test, a missing spec
  update), report it with the nearest related line and say so in `detail`.
- **Report nothing for taste.** Formatting and style are settled by oxfmt / oxlint
  (`docs/conventions.md` §5); do not re-litigate them.
- Return an empty list if you found nothing. Do not invent findings to look thorough.

## Phase 4 — Consolidate

Do this yourself, not in a subagent.

1. **Deduplicate across lenses.** The same defect reaches several lenses (an unvalidated payload
   is both `security` and `conventions`). Keep one finding, on the highest severity, and merge the
   reasoning.
2. **Suppress what is already on the PR.** Drop a finding when an existing comment — from anyone —
   makes the same point on the same file at a nearby line. One exception: if the thread is
   `isResolved` but the code still has the problem, report it again and open with "this was marked
   resolved but still applies at `<file>:<line>`".
3. **Verify what is expensive to be wrong about.** For every `blocker` and `major`, and for every
   `security` finding at any severity, re-read the cited code yourself and confirm the claim. Drop
   anything that does not survive. This is the step that decides whether the review is worth
   posting.
4. **Route by severity and confidence.**
   - `blocker` / `major` with `high` or `medium` confidence → inline comment
   - `minor` with `high` confidence → inline comment
   - `nit`, and anything at `low` confidence → the review body, `low` ones phrased as questions
5. **Cap the inline comments at 20.** Beyond that, keep the most severe and summarize the rest in
   the body. A review nobody reads to the end fixes nothing.

Write review comments in English. They land on a public repository, and
`docs/conventions.md` §7 applies to everything written into it.

## Phase 5 — Present and get approval

Print a summary **in the language the operator is using in the conversation**, not necessarily the
language of the review itself:

- one line per finding: severity, `file:line`, title
- which lenses ran, and which were skipped and why
- how many findings were suppressed as already-covered by existing comments
- what will be posted inline versus in the body

Then ask whether to post, edit, or discard. Wait for an answer. If the operator asks for edits,
apply them and present again.

## Phase 6 — Post the review

Build the payload in the scratchpad directory, then post it as one review:

```jsonc
{
  "commit_id": "<HEAD_SHA>",
  "event": "COMMENT",
  "body": "<the review body>",
  "comments": [
    { "path": "packages/worker/src/x.ts", "line": 42, "side": "RIGHT", "body": "..." }
  ]
}
```

```bash
gh api repos/$REPO/pulls/<n>/reviews --method POST --input <scratchpad>/review.json
```

- `commit_id` pins the review to the revision that was actually reviewed, so a push during the run
  does not silently move the comments.
- `line` is the line number in the file **at `HEAD_SHA`**, with `"side": "RIGHT"`. For a comment on
  a deleted line use `"side": "LEFT"`. For a range use `start_line` plus `line`.
- A `line` outside a diff hunk returns **422**. On 422, drop that comment, move its text into the
  body under "Additional notes (outside the diff)", and retry. Do not retry the same payload.
- Post exactly once. If the call fails after the retry, report the error and leave the review
  unposted rather than posting a partial one.

Review body template:

```markdown
## Review summary

<2–4 sentences: what the PR does, and the overall state.>

### Must fix
- `<file>:<line>` — <title>

### Worth considering
- <nits, and low-confidence findings phrased as questions>

### Checked
Lenses: correctness, conventions, security, spec consistency, tests, boundaries, compatibility.
<Skipped lenses and why, if any.>

<!-- posted by /pr-review -->
```

Keep the HTML comment marker: it is how a later run tells its own reviews from human ones.

Finally, report the review URL and a one-line summary to the operator.
