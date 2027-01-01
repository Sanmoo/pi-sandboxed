# Grilling sessions

Applies to every grilling session in this repository, whichever skill started it. The rules below are already decided: apply them directly, without asking the user whether they want them.

## Plan deep before splitting

The reader of a ticket is the least capable model that will implement it. It gets the spec and the ticket, and nothing from the conversation. The expensive reasoning stays in the session; the implementer receives a bounded problem.

- **The session decides** everything about product and architecture. The ticket fixes behavior and contracts; the implementer chooses the shape in code.
- **The spec states** responsibilities, contracts and invariants, with a decision table when the reaction varies by case. It answers the scenarios that apply: failure, concurrency, Sandbox restart or loss mid-run, state written before the change.
- **Each ticket states** today's behavior and the expected one, the decisions already made, the precedent in the code to reuse, what to preserve and what is out of scope. Acceptance criteria carry concrete scenarios, with values and event order.
- **Splitting comes after detailing.** The test for each ticket: can an implementer deliver it in a fresh context window without making a product or architecture decision? If a decision is missing, detail the plan. If context volume overflows or the mechanisms are independent, split the ticket. The number of tickets falls out of this test.

## Adversarial review

Before publishing a spec or tickets, and before asking the user to approve them, run the `spec-review` skill on the draft. It owns the reviewers, the material each one gets and the handling of findings; the reviewers receive this file as the repository's planning rules. If the skill is not installed, stop and tell the user.
