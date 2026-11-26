import assert from "node:assert/strict";
import test from "node:test";
import {
  appendGitCheckoutSection,
  buildGitCheckoutHtml,
  generateBranchName,
  hasGitCheckoutSection,
  slugifyTitle,
} from "../src/branch-name.js";

test("generateBranchName produces exact DCH branch format from requirement example", () => {
  const branchName = generateBranchName({
    projectIdentifier: "dch",
    sequenceId: 26,
    title: "Add employee attendance filter",
  });

  assert.equal(branchName, "DCH-26-add-employee-attendance-filter");
});

test("slugifyTitle normalizes unicode, punctuation, apostrophes, and whitespace", () => {
  assert.equal(
    slugifyTitle("Employee's & Manager’s — Café Résumé (v2)!"),
    "employees-managers-cafe-resume-v2"
  );
  assert.equal(
    slugifyTitle("   ---Fix   login / 2FA   flow___   "),
    "fix-login-2fa-flow"
  );
  assert.equal(slugifyTitle("!!! ??? ---"), "work-item");
  assert.equal(slugifyTitle(""), "work-item");
});

test("slugifyTitle truncates long titles cleanly on a word boundary", () => {
  const slug = slugifyTitle(
    "Implement comprehensive employee shift scheduling and attendance reconciliation dashboard",
    40
  );

  assert.ok(slug.length <= 40);
  assert.equal(slug, "implement-comprehensive-employee-shift");
});

test("generateBranchName validates project identifier and sequenceId", () => {
  assert.throws(
    () =>
      generateBranchName({
        projectIdentifier: "DCH-1!",
        sequenceId: 26,
        title: "Valid",
      }),
    /Invalid project identifier/
  );

  assert.throws(
    () =>
      generateBranchName({
        projectIdentifier: "DCH",
        sequenceId: 0,
        title: "Valid",
      }),
    /Invalid sequence_id/
  );
});

test("buildGitCheckoutHtml renders exact Git Checkout block with single checkout command", () => {
  const html = buildGitCheckoutHtml({
    branchName: "DCH-26-add-employee-attendance-filter",
  });

  assert.equal(
    html,
    "<p><strong>Git Checkout</strong></p><pre><code>git checkout -b DCH-26-add-employee-attendance-filter</code></pre>"
  );
});

test("appendGitCheckoutSection preserves existing rich HTML and appends cleanly", () => {
  const existing =
    "<p>Existing context for <strong>HRM</strong>.</p><ul><li>Keep me</li></ul>";
  const result = appendGitCheckoutSection(existing, {
    branchName: "DCH-26-add-employee-attendance-filter",
    baseBranch: "dev",
    projectIdentifier: "DCH",
    sequenceId: 26,
  });

  assert.equal(result.updated, true);
  assert.ok(result.descriptionHtml.startsWith(existing));
  assert.ok(
    result.descriptionHtml.endsWith(
      "<p><strong>Git Checkout</strong></p><pre><code>git checkout -b DCH-26-add-employee-attendance-filter</code></pre>"
    )
  );
});

test("appendGitCheckoutSection handles empty TipTap placeholders without leading blank tags", () => {
  for (const emptyValue of [null, undefined, "", "   ", "<p></p>", "<p><br></p>", "<p>&nbsp;</p>"]) {
    const result = appendGitCheckoutSection(emptyValue, {
      branchName: "DCH-26-add-employee-attendance-filter",
      baseBranch: "dev",
      projectIdentifier: "DCH",
      sequenceId: 26,
    });

    assert.equal(result.updated, true);
    assert.ok(
      result.descriptionHtml.startsWith("<p><strong>Git Checkout</strong></p>")
    );
  }
});

test("hasGitCheckoutSection prevents duplicate sections across formatting and title edits", () => {
  assert.equal(
    hasGitCheckoutSection(
      "<p>Notes</p><p><strong>Git Checkout</strong></p><pre><code>git checkout -b DCH-26-add-employee-attendance-filter</code></pre>",
      {
        branchName: "DCH-26-add-employee-attendance-filter",
        projectIdentifier: "DCH",
        sequenceId: 26,
      }
    ),
    true
  );

  assert.equal(
    hasGitCheckoutSection(
      "<p>Notes</p><p><strong>Git Checkout</strong></p><pre><code>git fetch origin\ngit switch dev\ngit pull origin dev\ngit switch -c DCH-26-add-employee-attendance-filter</code></pre>",
      {
        branchName: "DCH-26-add-employee-attendance-filter",
        projectIdentifier: "DCH",
        sequenceId: 26,
      }
    ),
    true
  );

  assert.equal(
    hasGitCheckoutSection(
      "<h3>Git Checkout</h3><pre><code>git switch -c DCH-26-old-title-slug</code></pre>",
      {
        branchName: "DCH-26-new-title-slug",
        projectIdentifier: "DCH",
        sequenceId: 26,
      }
    ),
    true
  );

  const noOp = appendGitCheckoutSection(
    "<p>Task</p><p><strong>Git Checkout</strong></p><pre><code>git switch -c DCH-26-old-title-slug</code></pre>",
    {
      branchName: "DCH-26-new-title-slug",
      baseBranch: "dev",
      projectIdentifier: "DCH",
      sequenceId: 26,
    }
  );
  assert.equal(noOp.updated, false);
});
