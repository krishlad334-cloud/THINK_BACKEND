const sanitizeTags = (tags, fallbackCategory = 'other') => {
  if (!Array.isArray(tags)) return [fallbackCategory || 'other'];
  const cleaned = tags
    .map((tag) => String(tag || '').trim().slice(0, 60))
    .filter(Boolean)
    .slice(0, 20);
  return cleaned.length ? cleaned : [fallbackCategory || 'other'];
};

const sanitizeAttachments = (attachments) => {
  if (!Array.isArray(attachments)) return [];
  return attachments
    .filter((item) => item && typeof item === 'object')
    .map((item) => ({
      name: String(item.name || 'attachment').trim().slice(0, 255),
      size: String(item.size || '').trim().slice(0, 40),
      type: String(item.type || 'document').trim().slice(0, 40),
      url: String(item.url || '').trim().slice(0, 500),
    }))
    .filter((item) => item.name || item.url)
    .slice(0, 20);
};

module.exports = {
  sanitizeTags,
  sanitizeAttachments,
};
