const DEFAULT_MAX_SLUG_LENGTH = 60;
const FALLBACK_SLUG = "work-item";

/**
 * Converts a Plane work item title into a lowercase kebab-case Git branch slug.
 *
 * @param {string} title
 * @param {number} [maxLength]
 * @returns {string}
 */
export function slugifyTitle(title, maxLength = DEFAULT_MAX_SLUG_LENGTH) {
  if (typeof title !== "string" || !title.trim()) {
    return FALLBACK_SLUG;
  }

  const normalized = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['\u2018\u2019"\u201c\u201d`]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

  if (!normalized) {
    return FALLBACK_SLUG;
  }

  if (normalized.length <= maxLength) {
    return normalized;
  }

  const truncated = normalized.slice(0, maxLength);
  const lastHyphen = truncated.lastIndexOf("-");
  const cleanBoundary =
    lastHyphen >= Math.floor(maxLength / 2)
      ? truncated.slice(0, lastHyphen)
      : truncated;

  return cleanBoundary.replace(/-+$/g, "") || FALLBACK_SLUG;
}

/**
 * Formats a Git branch name as `{PROJECT}-{sequence_id}-{title-slug}`.
 *
 * @param {{ projectIdentifier: string, sequenceId: number|string, title: string }} params
 * @returns {string}
 */
export function generateBranchName({ projectIdentifier, sequenceId, title }) {
  const cleanIdentifier = String(projectIdentifier ?? "")
    .trim()
    .toUpperCase();
  if (!/^[A-Z0-9]+$/.test(cleanIdentifier)) {
    throw new Error(`Invalid project identifier: "${projectIdentifier}"`);
  }

  const numericSeq = Number(sequenceId);
  if (!Number.isInteger(numericSeq) || numericSeq <= 0) {
    throw new Error(`Invalid sequence_id: "${sequenceId}"`);
  }

  const slug = slugifyTitle(title);
  return `${cleanIdentifier}-${numericSeq}-${slug}`;
}

/**
 * Escapes HTML special characters for safe embedding in Plane `description_html`.
 *
 * @param {string} value
 * @returns {string}
 */
export function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Builds the Plane-sanitized HTML block for the Git Checkout section.
 *
 * @param {{ branchName: string }} params
 * @returns {string}
 */
export function buildGitCheckoutHtml({ branchName }) {
  const safeBranch = escapeHtml(branchName);
  return `<p><strong>Git Checkout</strong></p><pre><code>git checkout -b ${safeBranch}</code></pre>`;
}

function htmlToPlainText(html) {
  return String(html)
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Detects whether a Plane description already contains a Git Checkout section
 * or branch command for the target work item.
 *
 * @param {string|null|undefined} descriptionHtml
 * @param {{ branchName: string, projectIdentifier: string, sequenceId: number|string }} params
 * @returns {boolean}
 */
export function hasGitCheckoutSection(
  descriptionHtml,
  { branchName, projectIdentifier, sequenceId }
) {
  if (!descriptionHtml || typeof descriptionHtml !== "string") {
    return false;
  }

  const plainText = htmlToPlainText(descriptionHtml);
  if (!plainText) {
    return false;
  }

  if (
    plainText.includes(`git switch -c ${branchName}`) ||
    plainText.includes(`git checkout -b ${branchName}`)
  ) {
    return true;
  }

  const hasHeadingAndBranchCreate =
    /\bgit checkout\b/i.test(plainText) &&
    /\bgit (?:checkout -b|switch -c)\b/i.test(plainText);
  if (hasHeadingAndBranchCreate) {
    return true;
  }

  const cleanId = escapeRegExp(
    `${String(projectIdentifier).trim().toUpperCase()}-${sequenceId}-`
  );
  const issueBranchPattern = new RegExp(
    `\\bgit (?:switch -c|checkout -b)\\s+${cleanId}`,
    "i"
  );
  return issueBranchPattern.test(plainText);
}

function isEffectivelyEmptyHtml(descriptionHtml) {
  if (!descriptionHtml || typeof descriptionHtml !== "string") {
    return true;
  }

  const withoutEmptyTags = descriptionHtml
    .replace(/<p>(?:\s|<br\s*\/?>|&nbsp;)*<\/p>/gi, "")
    .replace(/&nbsp;/gi, "")
    .trim();

  return withoutEmptyTags.length === 0;
}

/**
 * Idempotently appends the Git Checkout section to existing Plane HTML,
 * preserving all existing content verbatim.
 *
 * @param {string|null|undefined} existingDescriptionHtml
 * @param {{
 *   branchName: string,
 *   baseBranch?: string,
 *   projectIdentifier: string,
 *   sequenceId: number|string,
 * }} params
 * @returns {{ updated: boolean, descriptionHtml: string }}
 */
export function appendGitCheckoutSection(
  existingDescriptionHtml,
  { branchName, baseBranch = "dev", projectIdentifier, sequenceId }
) {
  if (
    hasGitCheckoutSection(existingDescriptionHtml, {
      branchName,
      projectIdentifier,
      sequenceId,
    })
  ) {
    return {
      updated: false,
      descriptionHtml: existingDescriptionHtml ?? "",
    };
  }

  const sectionHtml = buildGitCheckoutHtml({ branchName, baseBranch });

  if (isEffectivelyEmptyHtml(existingDescriptionHtml)) {
    return {
      updated: true,
      descriptionHtml: sectionHtml,
    };
  }

  return {
    updated: true,
    descriptionHtml: `${existingDescriptionHtml.trimEnd()}\n${sectionHtml}`,
  };
}
