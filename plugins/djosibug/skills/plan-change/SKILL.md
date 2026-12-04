---
name: plan-change
description: Use when scoping a software change, clarifying a feature, or breaking a specification into testable work.
---
# Plan a change

Read repository guidance and inspect the existing entry points, tests, and domain terminology. Resolve questions from the available evidence first. When a consequential product decision remains, ask one focused question with a proposed default.

Write a compact plan with the affected behavior, acceptance examples, likely files, and checks. Use existing glossary or architecture decision conventions if a new term or architectural choice needs recording. Break larger changes into independently verifiable slices and identify their dependencies. Start implementation when the user requested it, unless a consequential decision remains unresolved.

This workflow adapts [Superpowers](https://github.com/obra/superpowers) planning and [Matt Pocock’s engineering skills](https://github.com/mattpocock/skills) for domain modeling and ticket slicing.
