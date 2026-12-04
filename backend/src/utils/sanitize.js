const sanitizeStringArray = (arr, maxItems = 40, maxLen = 120, { unique = false } = {}) => {
  if (!Array.isArray(arr)) return [];
  const cleaned = arr
    .filter((item) => typeof item === 'string' || typeof item === 'number')
    .map((item) => String(item).trim().slice(0, maxLen))
    .filter(Boolean);

  const result = unique ? [...new Set(cleaned)] : cleaned;
  return result.slice(0, maxItems);
};

const UNSAFE_ATTACHMENT_URL_REGEX =
  /^(?:javascript|vbscript):|^data:(?:text\/html|image\/svg\+xml|application\/xhtml\+xml|text\/javascript|application\/javascript)/i;

const sanitizeAttachmentUrl = (rawUrl) => {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim().slice(0, 500);
  if (!trimmed) return '';
  if (UNSAFE_ATTACHMENT_URL_REGEX.test(trimmed)) {
    return '';
  }
  return trimmed;
};

const sanitizeTags = (tags, fallbackCategory = 'other') => {
  const cleaned = sanitizeStringArray(tags, 20, 60, { unique: true });
  return cleaned.length ? cleaned : [fallbackCategory || 'other'];
};

const sanitizeAttachments = (attachments) => {
  if (!Array.isArray(attachments)) return [];
  return attachments
    .filter((item) => item && typeof item === 'object' && !Array.isArray(item))
    .map((item) => ({
      name: String(typeof item.name === 'string' ? item.name : 'attachment').trim().slice(0, 255),
      size: String(typeof item.size === 'string' || typeof item.size === 'number' ? item.size : '')
        .trim()
        .slice(0, 40),
      type: String(typeof item.type === 'string' ? item.type : 'document').trim().slice(0, 40),
      url: sanitizeAttachmentUrl(item.url),
    }))
    .filter((item) => item.name || item.url)
    .slice(0, 20);
};

module.exports = {
  sanitizeStringArray,
  sanitizeTags,
  sanitizeAttachments,
};
