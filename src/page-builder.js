import { stripControlScript } from './page-viewer.js';

const LAST_PAGE_STORAGE_KEY = 'jarvis_last_page';
const MAX_OUTPUT_TOKENS = 16384;
const MAX_CALLS_PER_REQUEST = 3;

export function sanitizePageName(raw) {
  const slug = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return slug || 'jarvis-page';
}

export function cleanGeneratedHtml(rawText) {
  let s = String(rawText || '').trim();
  // Strip markdown code fences if present
  s = s.replace(/^\s*```(?:html)?\s*\r?\n?/i, '').replace(/\r?\n?\s*```\s*$/i, '').trim();
  const docIdx = s.search(/<!doctype\s+html/i);
  const htmlIdx = s.search(/<html[\s>]/i);
  const start = docIdx >= 0 ? docIdx : htmlIdx;
  if (start > 0) {
    s = s.slice(start);
  }
  const endMatch = s.match(/<\/html>/i);
  if (endMatch && endMatch.index != null) {
    s = s.slice(0, endMatch.index + endMatch[0].length);
  }
  return stripControlScript(s);
}

export function saveLastPageToStorage(name, cleanHtml) {
  const safeName = sanitizePageName(name);
  const html = stripControlScript(cleanHtml);
  if (!html) return;
  try {
    localStorage.setItem(LAST_PAGE_STORAGE_KEY, JSON.stringify({ name: safeName, html }));
  } catch {}
}

export function loadLastPageFromStorage() {
  try {
    const raw = localStorage.getItem(LAST_PAGE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed?.html && parsed?.name) {
      return {
        name: sanitizePageName(parsed.name),
        html: stripControlScript(parsed.html),
      };
    }
  } catch {}
  return null;
}

function buildPagePrompt(description) {
  return `Create a complete, polished, responsive single-file landing page for: ${description}

Strict requirements:
1. Output ONLY one self-contained HTML file starting with <!DOCTYPE html> and ending with </html>, with all CSS in <style> and all JS in <script>. Do NOT wrap in markdown code fences.
2. No external scripts or external images (use CSS gradients, shapes, and emoji only). Google Fonts <link> is allowed.
3. Never use alert(), confirm(), or prompt(); display all feedback inside the page.
4. Make the page rich and tall enough to scroll smoothly through all of these sections in order:
   - nav (sticky/top navigation with links that smoothly scroll to each section, plus an "Order now" button and a "Book a table" button)
   - hero (headline, subtext, "Order now" button that opens a small in-page order popup modal, and "Book a table" button that scrolls to the booking form)
   - menu (with clear items and prices)
   - about
   - reviews
   - "Book a table" section containing a <form> with ONLY two fields:
     1) A text <input type="text" name="name" id="booking-name" required> with <label for="booking-name">Name</label>
     2) A <select name="guests" id="booking-guests"> with options 1 through 10 and <label for="booking-guests">Number of people</label>
     Plus a submit button labeled "Book a table". No email, phone, date, time, or any other inputs.
   - opening hours
   - contact
   - footer
5. Form behavior: on submit, call event.preventDefault() and display "Table booked for <guests>, <name>!" visibly inside the page near the form. Never send data to any server.
6. Every button must work visibly: nav links scroll to sections, "Order now" opens/closes a neat in-page order popup, and "Book a table" buttons scroll to the form.`;
}

function editPagePrompt(currentHtml, change) {
  return `Update the following self-contained HTML page according to this requested change: ${change}

Strict requirements:
1. Output ONLY the full updated HTML file starting with <!DOCTYPE html> and ending with </html>, with inline <style> and <script>. Do NOT wrap in markdown fences.
2. No external scripts or external images (CSS gradients, shapes, emoji, and Google Fonts only). Never use alert(), confirm(), or prompt().
3. Preserve the "Book a table" form with ONLY its two fields: text input (name="name", label "Name") and select 1..10 (name="guests", label "Number of people"), plus the "Book a table" submit button and its in-page confirmation "Table booked for <guests>, <name>!".
4. Keep all sections (nav, hero, menu, about, reviews, Book a table, opening hours, contact, footer) and interactive buttons working.

Current HTML:
${currentHtml}`;
}

const STOP_WORDS = new Set([
  'build', 'make', 'create', 'design', 'generate', 'me', 'a', 'an', 'the',
  'landing', 'page', 'website', 'web', 'site', 'for', 'with', 'and', 'of',
  'that', 'has', 'have', 'form', 'table', 'booking',
]);

function derivePageName(description) {
  const words = String(description || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(w => w && !STOP_WORDS.has(w));
  if (words.length > 0) {
    return sanitizePageName(words.slice(0, 3).join('-'));
  }
  return sanitizePageName(description);
}

export function createPageBuilder({ flash }) {
  const build = async description => {
    const res = await flash.generateStream({
      contents: [{ role: 'user', parts: [{ text: buildPagePrompt(description) }] }],
      config: { maxOutputTokens: MAX_OUTPUT_TOKENS },
      maxCalls: MAX_CALLS_PER_REQUEST,
    });
    const html = cleanGeneratedHtml(res?.text || '');
    if (!html || !/<html[\s>]/i.test(html)) {
      throw new Error('Generated page HTML was incomplete');
    }
    const name = derivePageName(description);
    saveLastPageToStorage(name, html);
    return { name, html };
  };

  const edit = async ({ name, html, change }) => {
    const clean = stripControlScript(html);
    if (!clean) throw new Error('No open page to edit');
    const res = await flash.generateStream({
      contents: [{ role: 'user', parts: [{ text: editPagePrompt(clean, change) }] }],
      config: { maxOutputTokens: MAX_OUTPUT_TOKENS },
      maxCalls: MAX_CALLS_PER_REQUEST,
    });
    const updatedHtml = cleanGeneratedHtml(res?.text || '');
    if (!updatedHtml || !/<html[\s>]/i.test(updatedHtml)) {
      throw new Error('Updated page HTML was incomplete');
    }
    const safeName = sanitizePageName(name);
    saveLastPageToStorage(safeName, updatedHtml);
    return { name: safeName, html: updatedHtml };
  };

  return {
    build,
    edit,
  };
}
