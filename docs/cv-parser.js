/**
 * cv-parser.js — in-browser CV text extraction
 *
 * Supports PDF (via pdf.js), DOCX (via mammoth.js), and plain text.
 * All processing is local. No data leaves the browser.
 * Libraries are imported from vendor/ — no external network requests.
 *
 * Usage:
 *   import { extractText } from "./cv-parser.js";
 *   const text = await extractText(file);  // File object from <input type="file">
 */

// Lazy-import pdf.js and mammoth only when needed to avoid loading 1.5MB upfront.
// The dynamic import path is relative to this module file.

/**
 * Extract plain text from a File object.
 * @param {File} file
 * @returns {Promise<string>} extracted text
 * @throws {Error} with a user-readable message on failure
 */
export async function extractText(file) {
  const ext = file.name.split(".").pop().toLowerCase();

  if (ext === "pdf") {
    return extractPdf(file);
  }
  if (ext === "docx") {
    return extractDocx(file);
  }
  // Plain text, Markdown, RTF (best effort), or anything else
  return extractPlainText(file);
}

async function extractPlainText(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = e => {
      const text = (e.target.result || "").trim();
      if (!text) reject(new Error("The file appears to be empty."));
      else resolve(text);
    };
    reader.onerror = () => reject(new Error("Could not read the file."));
    reader.readAsText(file);
  });
}

async function extractPdf(file) {
  let pdfjsLib;
  try {
    pdfjsLib = await import("./vendor/pdf.min.mjs");
    pdfjsLib.GlobalWorkerOptions.workerSrc = "./vendor/pdf.worker.min.mjs";
  } catch (e) {
    throw new Error("Could not load the PDF library. Try reloading the page.");
  }

  const arrayBuffer = await file.arrayBuffer();
  let pdf;
  try {
    const loadingTask = pdfjsLib.getDocument({ data: arrayBuffer });
    pdf = await loadingTask.promise;
  } catch (e) {
    throw new Error(`Could not open the PDF: ${e.message}`);
  }

  const pages = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const content = await page.getTextContent();
    const pageText = content.items.map(item => item.str).join(" ");
    pages.push(pageText);
  }

  const text = pages.join("\n").replace(/\s{3,}/g, "  ").trim();
  if (!text) {
    throw new Error(
      "No text found in this PDF. It may be a scanned image.\n" +
      "Try pasting your CV text into the box below instead."
    );
  }
  return text;
}

async function extractDocx(file) {
  let mammoth;
  try {
    mammoth = await import("./vendor/mammoth.min.mjs");
  } catch (e) {
    throw new Error("Could not load the DOCX library. Try reloading the page.");
  }

  const arrayBuffer = await file.arrayBuffer();
  let result;
  try {
    result = await mammoth.extractRawText({ arrayBuffer });
  } catch (e) {
    throw new Error(`Could not read the DOCX file: ${e.message}`);
  }
  const text = (result.value || "").trim();
  if (!text) {
    throw new Error("No text found in the DOCX file. Try saving as plain text.");
  }
  return text;
}
