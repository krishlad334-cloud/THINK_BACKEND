/**
 * Sanitizes profile collection fields (services, experience, education, portfolio)
 * before persisting them to the User document.
 */
const sanitizeServices = (arr, fallbackPrice = 150) => {
  if (!Array.isArray(arr)) return [];
  const defaultPrice = Number.isFinite(Number(fallbackPrice)) && Number(fallbackPrice) >= 0
    ? Number(fallbackPrice)
    : 150;

  return arr
    .map((srv, idx) => {
      if (typeof srv === 'string') {
        const title = srv.trim().slice(0, 160);
        if (!title) return null;
        return {
          id: `srv-${Date.now()}-${idx}`,
          title,
          price: defaultPrice,
          duration: '60 min Consultation',
        };
      }
      if (!srv || typeof srv !== 'object') return null;
      const title = String(srv.title || '').trim().slice(0, 160);
      if (!title) return null;
      const parsedPrice = Number(srv.price);
      return {
        id: String(srv.id || `srv-${Date.now()}-${idx}`).trim(),
        title,
        price: Number.isFinite(parsedPrice) && parsedPrice >= 0 ? parsedPrice : 150,
        duration: String(srv.duration || '60 min Consultation').trim().slice(0, 80),
      };
    })
    .filter(Boolean)
    .slice(0, 20);
};

const sanitizeExperience = (arr) => {
  if (!Array.isArray(arr)) return [];
  return arr
    .map((exp, idx) => {
      if (!exp || typeof exp !== 'object') return null;
      const company = String(exp.company || '').trim().slice(0, 120);
      const role = String(exp.role || '').trim().slice(0, 120);
      if (!company && !role) return null;
      return {
        id: String(exp.id || `exp-${Date.now()}-${idx}`).trim(),
        company: company || 'Organization',
        role: role || 'Specialist',
        period: String(exp.period || '').trim().slice(0, 80),
        description: String(exp.description || '').trim().slice(0, 500),
      };
    })
    .filter(Boolean)
    .slice(0, 20);
};

const sanitizeEducation = (arr) => {
  if (!Array.isArray(arr)) return [];
  return arr
    .map((edu, idx) => {
      if (!edu || typeof edu !== 'object') return null;
      const school = String(edu.school || '').trim().slice(0, 160);
      const degree = String(edu.degree || '').trim().slice(0, 160);
      if (!school && !degree) return null;
      return {
        id: String(edu.id || `edu-${Date.now()}-${idx}`).trim(),
        school: school || 'Institution',
        degree: degree || 'Degree',
        year: String(edu.year || '').trim().slice(0, 20),
      };
    })
    .filter(Boolean)
    .slice(0, 20);
};

const sanitizePortfolio = (arr) => {
  if (!Array.isArray(arr)) return [];
  return arr
    .map((item, idx) => {
      if (!item || typeof item !== 'object') return null;
      const title = String(item.title || '').trim().slice(0, 160);
      if (!title) return null;
      return {
        id: String(item.id || `port-${Date.now()}-${idx}`).trim(),
        title,
        description: String(item.description || '').trim().slice(0, 600),
        tag: String(item.tag || 'Case Study').trim().slice(0, 60),
        link: String(item.link || '').trim().slice(0, 300),
      };
    })
    .filter(Boolean)
    .slice(0, 20);
};

module.exports = {
  sanitizeServices,
  sanitizeExperience,
  sanitizeEducation,
  sanitizePortfolio,
};
