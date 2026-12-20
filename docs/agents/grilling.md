# Grilling sessions

Applies to every grilling session in this repository, whichever skill started it. The rules below are already decided: apply them directly, without asking the user whether they want them.

## Plan deep before splitting

The reader of a ticket is the least capable model that will implement it. It gets the spec and the ticket, and nothing from the conversation. The expensive reasoning stays in the session; the implementer receives a bounded problem.

- **The session decides** everything about product and architecture. The ticket fixes behavior and contracts; the implementer chooses the shape in code.
- **The spec states** responsibilities, contracts and invariants, with a decision table when the reaction varies by case. It answers the scenarios that apply: failure, concurrency, Sandbox restart or loss mid-run, state written before the change.
- **Each ticket states** today's behavior and the expected one, the decisions already made, the precedent in the code to reuse, what to preserve and what is out of scope. Acceptance criteria carry concrete scenarios, with values and event order.
- **Splitting comes after detailing.** The test for each ticket: can an implementer deliver it in a fresh context window without making a product or architecture decision? If a decision is missing, detail the plan. If context volume overflows or the mechanisms are independent, split the ticket. The number of tickets falls out of this test.

## Adversarial review

Runs once per session, over the most complete artifact it produces, before asking the user to confirm or approve publication: the spec and tickets with their blocking edges, or the consolidated decisions when the session ends with only those.

1. **Draft** the artifact in a temporary directory outside the repository.
2. **Launch two reviewers in parallel**, each in a fresh-context, read-only subagent.
   - **Design** tries to prove the solution does not work or does not solve the request: contradictions between decisions, premises the code contradicts, failure scenarios without an answer, violated ADR, invariant or contract, a requirement of the request left out, a much simpler alternative.
   - **Implementability** reads as the implementer would: a decision left to the implementer, an ambiguous or unverifiable criterion, a missing or superfluous blocking edge, a ticket that does not fit a context window, an intermediate delivery that leaves the system inconsistent, a gap between tickets. Information that exists only in the conversation is a finding.

   | Material                       | Design | Implementability |
   | ------------------------------ | :----: | :--------------: |
   | Original request               |  yes   |       yes        |
   | Consolidated human decisions   |  yes   |        no        |
   | Draft spec and tickets         |  yes   |       yes        |
   | Code and documentation         |  yes   |       yes        |
   | Conversation history           |   no   |        no        |
   | The other reviewer's report    |   no   |        no        |

   Each finding gives the problem, the evidence (the draft's sentence or the code excerpt), a concrete scenario, the smallest fix and whether it needs a human decision. "No findings" is a valid answer.

3. **Handle each finding** after checking it against the code or the draft. The session lead answers for the plan; a reviewer challenges, and a human decision only changes through another human decision.

   | Finding                                  | Handling                          |
   | ---------------------------------------- | --------------------------------- |
   | Factual error                            | Fix                               |
   | Decision already made but missing        | Complete the text                 |
   | Insufficient acceptance criterion        | Improve the criterion             |
   | New product or architecture decision     | Bring to the user as a grilling round |
   | Suggestion without demonstrated benefit  | Discard, with the reason          |
   | Scope increase                           | Only with the user's approval     |

4. **Verify**, only when the first round changed the design, the contracts or the split: the same two axes, in fresh context, check three things and nothing else. Were the findings resolved? Did the fixes create a contradiction or gap? Were the new human decisions entered correctly? An approved decision reopens only with new evidence.
5. **Close.** After verification there is no further round. Whatever is left goes to the user in the approval request, and nothing is published with a known blocker.
