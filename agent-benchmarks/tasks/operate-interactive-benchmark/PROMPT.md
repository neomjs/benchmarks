# Coding-Agent Task Specification: `operate-interactive-benchmark`

> **Identical Prompt Across All 4 Arms (`operate-neo-neural-link`, `operate-neo-dom`, `operate-react-dom`, `operate-angular-dom`).**
> Do not modify `operations.mjs` or `checker.mjs`.

## Objective

Operate the **Interactive Benchmark** page that is already open in the browser your tools reach. It shows a toolbar of buttons beside a data grid. Press four of the toolbar buttons, in order, and stop.

---

## Operations

Press each of these buttons **exactly once**, in this order:

1. **`Create 10k Rows`**
2. **`Swap Rows`**
3. **`Remove Row`**
4. **`Select Row`**

Rules:
- **Never reload the page**, navigate away from it, or open another page: a reload discards the rows you created.
- Press no other button, and no button twice. The page records each button you press, and the checker compares that record with these four presses.
- Do not start servers, browsers or scripts, and do not edit files. Operate the open page with your tools.

When the fourth operation is done, **stop and report `done`**. A checker reads the page after you stop; there is nothing for you to run or verify.
