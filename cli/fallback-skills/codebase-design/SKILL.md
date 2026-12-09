---
name: codebase-design
description: Design deep modules with narrow interfaces, clear seams, and high testability.
---

# Codebase Design (Offline Core)

1. Favor deep modules (simple interface hiding rich implementation) over shallow pass-through wrappers.
2. Define clear seams between pure logic, I/O boundaries, and host adapters.
3. Eliminate redundant exports and avoid duplicating truth across files.
