import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { createRegisterTools } from './tools.js';
import { withBrowserTelemetry } from './telemetry.js';
import {
  EMAIL_FIELD_SELECTOR,
  PASSWORD_FIELD_SELECTOR,
  fillLoginField,
  isLoginUrl,
  describeLoginPage,
  failedRequestRecorder,
} from './login.js';
import { attachmentLabel, type AttachmentFile } from './attachments.js';
import type {
  FetchPetConfig,
  Claim,
  ClaimDetails,
  ClaimSubmissionData,
  ClaimSubmissionResult,
} from './types.js';
import { randomBytes } from 'crypto';
import { mkdirSync, existsSync, writeFileSync } from 'fs';
import { join } from 'path';

const BASE_URL = 'https://my.fetchpet.com';

/**
 * Fetch Pet client interface
 * Defines all methods for interacting with the Fetch Pet insurance portal
 */
export interface IFetchPetClient {
  /**
   * Initialize the browser and log in to Fetch Pet
   * Must be called before using other methods
   */
  initialize(): Promise<void>;

  /**
   * Prepare a claim for submission by filling out the form
   * Does NOT submit - just validates and returns what would be submitted
   */
  prepareClaimToSubmit(
    petName: string,
    invoiceDate: string,
    invoiceAmount: string,
    providerName: string,
    claimDescription: string,
    invoiceFile?: AttachmentFile,
    medicalRecordsFile?: AttachmentFile
  ): Promise<ClaimSubmissionData>;

  /**
   * Actually submit a prepared claim
   * Requires user confirmation via token from prepareClaimToSubmit
   */
  submitClaim(confirmationToken: string): Promise<ClaimSubmissionResult>;

  /**
   * Get all claims (both active and historical)
   */
  getClaims(): Promise<Claim[]>;

  /**
   * Get detailed information about a specific claim
   * Including EOB, invoice summaries, and downloads
   */
  getClaimDetails(claimId: string): Promise<ClaimDetails>;

  /**
   * Get the current page URL
   */
  getCurrentUrl(): Promise<string>;

  /**
   * Close the browser
   */
  close(): Promise<void>;

  /**
   * Get the configuration
   */
  getConfig(): FetchPetConfig;
}

/**
 * A browser this server should USE rather than LAUNCH.
 *
 * strad's single collapsed bundle co-locates fetchpet, good-eggs and pointsyeah
 * in one container. Three Chromiums in one 1-vCPU box is three ~545MB peaks
 * competing for one core, so the host launches ONE Chromium (with the same
 * playwright-extra stealth plugin applied at the browser level) and hands it to
 * each server through this seam. Each server still opens its OWN context — the
 * logged-in Fetch Pet session stays isolated from Good Eggs'.
 *
 * Unset (the default, and how the standalone fetchpet image runs): this server
 * launches and owns its own browser exactly as before.
 */
export type SharedBrowserProvider = () => Promise<import('playwright').Browser>;

let sharedBrowserProvider: SharedBrowserProvider | null = null;

export function setSharedBrowserProvider(provider: SharedBrowserProvider | null): void {
  sharedBrowserProvider = provider;
}

/**
 * Fetch Pet client implementation using Playwright
 */
export class FetchPetClient implements IFetchPetClient {
  private browser: import('playwright').Browser | null = null;
  private context: import('playwright').BrowserContext | null = null;
  private page: import('playwright').Page | null = null;
  private config: FetchPetConfig;
  private isInitialized = false;
  /** False when the browser came from a host (see SharedBrowserProvider): we
   *  close our context on teardown, never someone else's browser. */
  private ownsBrowser = true;
  /** The re-sign-in in flight, shared by every call that found the session gone. */
  private signingIn: Promise<void> | null = null;

  /**
   * Told about every re-sign-in after the boot login: `null` when it worked, the
   * error when it did not. `createMCPServer` wires this to the same failed and
   * recovered callbacks the boot login reports through.
   */
  onSessionSignIn: ((error: Error | null) => void) | null = null;

  /**
   * Told each time a portal page loads signed in. This, not a sign-in that
   * reports success, is what resets the sign-in backoff: Fetch can accept the
   * form and still answer every page with it.
   */
  onPortalReached: (() => void) | null = null;

  // Store pending claim data for submission confirmation
  private pendingClaimData: ClaimSubmissionData | null = null;
  private pendingConfirmationToken: string | null = null;
  private pendingTokenCreatedAt: number | null = null;
  // Token expires after 2 minutes (browser modal may close after this)
  private static readonly TOKEN_EXPIRY_MS = 120_000;

  constructor(config: FetchPetConfig) {
    this.config = config;
    // Ensure download directory exists
    if (!existsSync(config.downloadDir)) {
      mkdirSync(config.downloadDir, { recursive: true });
    }
  }

  private async ensureBrowser(): Promise<import('playwright').Page> {
    if (!this.page) {
      // Also what a call holding a client that was retired mid-call sees: a
      // failed re-sign-in closes the client so the next call backs off.
      throw new Error(
        'The Fetch session is not open (not yet signed in, or closed after a failed sign-in) — retry the call'
      );
    }
    return this.page;
  }

  /**
   * Click a button inside the MuiDialog claim form using JavaScript.
   *
   * The claim form is rendered as a MuiDialog (`MuiDialog-root generic-dialog`)
   * whose content is taller than the viewport. The `MuiDialog-container
   * MuiDialog-scrollPaper` div intercepts pointer events on buttons that are
   * below the visible scroll area (e.g., Submit at Y=1308 vs viewport height
   * 1080). Playwright's built-in click() respects actionability checks and
   * will time out because it cannot click through the scroll container.
   *
   * Using page.evaluate() to scrollIntoView + click() in JavaScript bypasses
   * this Playwright limitation and reliably clicks buttons anywhere in the
   * dialog, regardless of scroll position.
   */
  private async clickButtonInDialog(
    page: import('playwright').Page,
    buttonSelector: string
  ): Promise<boolean> {
    return page.evaluate((selector) => {
      const btn = document.querySelector(selector);
      if (!btn || !(btn instanceof HTMLElement)) return false;
      btn.scrollIntoView({ block: 'center' });
      btn.click();
      return true;
    }, buttonSelector);
  }

  /**
   * Dismiss any overlay dialogs that appear on top of the claim form.
   *
   * After certain actions (e.g., clicking Continue on the invoice upload dialog),
   * the Fetch Pet site may show an informational overlay dialog (class
   * `MuiDialog-root generic-dialog`) on top of the claim form. This dialog
   * blocks the submit button and must be dismissed before submission.
   *
   * We detect multiple stacked MuiDialog-root elements and dismiss the topmost
   * overlay by clicking its primary action button (e.g., "Continue", "OK",
   * "Got it", "Close") or its close/X button. We avoid pressing Escape because
   * that can close ALL dialogs including the claim form, navigating away from
   * the page entirely.
   */
  private async dismissOverlayDialogs(page: import('playwright').Page): Promise<void> {
    // Check how many MuiDialog-root elements exist
    const dialogCount = await page.evaluate(
      () => document.querySelectorAll('.MuiDialog-root').length
    );

    if (dialogCount <= 1) {
      // Only the claim form dialog (or no dialog at all) — nothing to dismiss
      return;
    }

    // Multiple dialogs stacked. The last one in DOM order is the topmost overlay.
    // Try to dismiss it by clicking a known action/dismiss button.
    const dismissed = await page.evaluate(() => {
      const dialogs = document.querySelectorAll('.MuiDialog-root');
      const topDialog = dialogs[dialogs.length - 1] as HTMLElement;
      if (!topDialog) return false;

      // Look for common dismiss/action button texts
      const dismissTexts = [
        'Continue',
        'OK',
        'Got it',
        'I understand',
        'Dismiss',
        'Done',
        'Confirm',
        'Accept',
      ];

      const buttons = Array.from(topDialog.querySelectorAll('button')) as HTMLButtonElement[];

      // First try to find and click a dismiss button by text
      for (const btn of buttons) {
        const text = btn.textContent?.trim() || '';
        for (const dismissText of dismissTexts) {
          if (text.includes(dismissText)) {
            btn.scrollIntoView({ block: 'center' });
            btn.click();
            return true;
          }
        }
      }

      // If no dismiss button found, try the close/X button (usually an icon button
      // with aria-label="close" or a small button at the top-right of the dialog)
      const closeBtn = topDialog.querySelector(
        'button[aria-label="close"], button[aria-label="Close"], .MuiDialog-paper button:first-child'
      ) as HTMLButtonElement | null;
      if (closeBtn) {
        // Only click if it looks like a close button (small, icon-only)
        const text = closeBtn.textContent?.trim() || '';
        if (text.length <= 2 || closeBtn.getAttribute('aria-label')?.toLowerCase() === 'close') {
          closeBtn.click();
          return true;
        }
      }

      // Last resort: click the backdrop (the overlay behind the dialog)
      // This is risky because it might close the claim form too, but it's
      // better than leaving the overlay blocking the submit button.
      const backdrop = topDialog.querySelector('.MuiBackdrop-root') as HTMLElement | null;
      if (backdrop) {
        backdrop.click();
        return true;
      }

      return false;
    });

    if (dismissed) {
      // Wait for the dialog to close and animations to complete
      await page.waitForTimeout(1500);

      // Recursively check for more overlay dialogs
      await this.dismissOverlayDialogs(page);
    }
  }

  /**
   * Extract claim data from active claim cards on the current page.
   * The history tab uses extractHistoricalClaimsFromPage instead,
   * due to a completely different DOM structure.
   */
  private async extractClaimsFromPage(
    page: import('playwright').Page,
    defaultStatus: string
  ): Promise<Claim[]> {
    const claims: Claim[] = [];
    const claimCards = await page.$$('.claim-card-data-list');

    for (let i = 0; i < claimCards.length; i++) {
      const card = claimCards[i];

      // Get pet name from .pet-name or .claims-title
      const petEl = await card.$('.pet-name, .claims-title');
      const petName = petEl ? (await petEl.textContent())?.trim() || 'Unknown Pet' : 'Unknown Pet';

      // Get status from .status-text.status
      const statusEl = await card.$('.status-text.status');
      const status = statusEl
        ? (await statusEl.textContent())?.trim().toLowerCase() || defaultStatus
        : defaultStatus;

      // Get payout/amount from .claim-invoice-details.fw-700
      const amountEl = await card.$('.claim-invoice-details.fw-700');
      const claimAmount = amountEl ? (await amountEl.textContent())?.trim() || '' : '';

      // Get reason for visit from .treated-for, .disease
      const reasonEl = await card.$('.treated-for, .disease, .claim-id.treated-for');
      const description = reasonEl ? (await reasonEl.textContent())?.trim() : undefined;

      // Include index to ensure uniqueness when pet+description are the same
      const claimId = `claim-${i}-${petName}-${description || 'unknown'}`
        .replace(/\s+/g, '-')
        .toLowerCase();

      claims.push({
        claimId,
        petName,
        claimDate: '', // Date not visible on card, only in modal
        claimAmount,
        status,
        description,
      });
    }

    return claims;
  }

  async initialize(): Promise<void> {
    if (this.isInitialized) {
      return;
    }

    if (sharedBrowserProvider) {
      // A host owns the browser (strad's collapsed bundle). It applied the same
      // stealth plugin at launch, and stealth patches the Browser object itself,
      // so contexts we open on it are evasion-equipped exactly as our own would be.
      this.browser = await sharedBrowserProvider();
      this.ownsBrowser = false;
    } else {
      // Use playwright-extra with stealth plugin for better bot detection avoidance
      const playwrightExtra = await import('playwright-extra');
      const chromium = playwrightExtra.chromium;
      const StealthPlugin = (await import('puppeteer-extra-plugin-stealth')).default;

      chromium.use(StealthPlugin());

      // Timed and counted, and the returned browser gets a `disconnected` listener
      // that reports a crash together with the container's memory pressure at that
      // instant — which is the only way to tell an OOM-killed Chromium apart from
      // one that died on a bad page. No-ops entirely when no telemetry bootstrap
      // is loaded. See shared/src/telemetry.ts.
      //
      // Only OUR OWN launch is wrapped: a browser handed to us by a host (the
      // collapsed bundle) was launched — and instrumented — by that host, and
      // double-counting it would report two Chromiums where one exists.
      this.browser = await withBrowserTelemetry('fetchpet', () =>
        chromium.launch({
          headless: this.config.headless,
          args: [
            '--disable-blink-features=AutomationControlled',
            '--disable-dev-shm-usage',
            '--no-sandbox',
          ],
        }),
      );
      this.ownsBrowser = true;
    }

    this.context = await this.browser.newContext({
      viewport: { width: 1920, height: 1080 },
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      acceptDownloads: true,
    });

    this.page = await this.context.newPage();
    this.page.setDefaultTimeout(this.config.timeout);

    await this.signIn();

    this.isInitialized = true;
  }

  /**
   * Sign in on our page: load the portal, fill the form, and confirm we left it.
   *
   * Called once by `initialize()`, and again by `openAuthenticated()` whenever
   * Fetch has dropped the session and answers a portal page with its login form.
   */
  private async signIn(): Promise<void> {
    const page = await this.ensureBrowser();
    // Fetch's own requests that fail while the login page loads — a blocked
    // API call is the likeliest reason the form never renders.
    const recorder = failedRequestRecorder();
    page.on('response', recorder.onResponse);
    page.on('requestfailed', recorder.onRequestFailed);
    try {
      // Navigate to login page
      await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(3000);

      // Fill in login credentials. Fetch Pet is a React app, so the form may not
      // be in the DOM yet — both fields are found with a WAITING locator over a
      // union of every shape the field has carried. See login.ts.
      let field = 'email';
      try {
        await fillLoginField(
          page,
          EMAIL_FIELD_SELECTOR,
          this.config.username,
          this.config.timeout
        );
        field = 'password';
        await fillLoginField(
          page,
          PASSWORD_FIELD_SELECTOR,
          this.config.password,
          this.config.timeout
        );
      } catch (error) {
        // Say what was on screen instead of the field. See describeLoginPage.
        const first = (error instanceof Error ? error.message : String(error)).split('\n')[0];
        const seen = await describeLoginPage(page, recorder.failed, [
          this.config.username,
          this.config.password,
        ]);
        throw new Error(`Fetch's ${field} field did not appear (${first}) — Fetch served: ${seen}`);
      }
    } finally {
      page.off('response', recorder.onResponse);
      page.off('requestfailed', recorder.onRequestFailed);
    }

    // Click sign in button, then wait for post-login indicators.
    // We avoid Promise.all([waitForURL, click]) because waitForURL with the default
    // 'load' waitUntil can hang when third-party resources (analytics, ads) fail to load.
    // Instead, click the button and poll for URL change or dashboard elements.
    // Note: Splitting click() and waitForFunction() is safe here because Playwright's
    // waitForFunction() survives page navigations by re-evaluating in new execution contexts,
    // unlike waitForURL('load') which depends on the load event firing.
    const signInButton = await page.$(
      'button[type="submit"], button:has-text("Sign In"), button:has-text("Log In"), button:has-text("Login")'
    );
    if (signInButton) {
      await signInButton.click();
    } else {
      await page.click('button:has-text("Sign"), button:has-text("Log")');
    }

    // Wait for either: URL changes away from login, or dashboard nav appears.
    // On timeout, fall through to the login verification below which provides
    // a more specific error message.
    await page
      .waitForFunction(
        () => {
          const url = window.location.href;
          // Off the sign-in page (the same pathname rule as isLoginUrl)
          const path = new URL(url).pathname.toLowerCase();
          if (!/^\/(login|signin|sign-in|log-in)(\/|$)/.test(path)) return true;
          // Also check for dashboard elements (sidebar nav links)
          if (document.querySelector('a[href="/claims"], a[href="/home"]')) return true;
          return false;
        },
        { timeout: this.config.timeout }
      )
      .catch((error) => {
        // Only swallow timeouts; re-throw unexpected errors
        if (error instanceof Error && error.message.includes('Timeout')) {
          return; // Fall through to login verification below
        }
        throw error;
      });

    // Wait for SPA to settle after redirect
    await page.waitForTimeout(3000);

    // Verify login was successful by checking URL or presence of dashboard elements
    const currentUrl = page.url();
    if (isLoginUrl(currentUrl)) {
      // Save debug screenshot for troubleshooting
      await page
        .screenshot({ path: join(this.config.downloadDir, `login-debug-${Date.now()}.png`) })
        .catch(() => {});

      // Check for specific login error messages (not generic error classes which may have false positives)
      const errorMsg = await page.$('.error-text, [role="alert"]');
      if (errorMsg) {
        const errorText = (await errorMsg.textContent())?.trim();
        if (errorText) {
          throw new Error(`Login failed: ${errorText}`);
        }
      }
      throw new Error('Login failed - still on login page. Check your credentials.');
    }
  }

  /**
   * Load a portal page, signing in again first if Fetch has dropped our session.
   *
   * The login at boot is held for the life of the process, and Fetch's session
   * is not. Once it expires, every portal URL redirects to
   * `/login?redirect=…`, and a scrape that does not check reads the login form
   * as an account with no claims and no "Submit a claim" button, while the
   * mount reports itself healthy.
   *
   * So: wait for either the page's own content or the login form, whichever
   * renders first. On the login form, sign in and load the page once more. If
   * Fetch still answers with its login form after a fresh sign-in, throw —
   * an error the caller sees beats an empty result it believes.
   *
   * A re-sign-in is reported through `onSessionSignIn`, so the host's degraded
   * mark covers it the way it covers the boot login. `submitClaim` does not come
   * through here: it acts on the modal `prepareClaimToSubmit` left open, and a
   * sign-in would close it, so a session that lapses between the two fails the
   * submit and the claim has to be prepared again.
   */
  private async openAuthenticated(
    path: string,
    readySelector: string,
    timeoutMs = 10000
  ): Promise<import('playwright').Page> {
    const page = await this.ensureBrowser();
    for (let attempt = 0; ; attempt++) {
      await page.goto(`${BASE_URL}${path}`, { waitUntil: 'domcontentloaded' });
      await page
        .waitForSelector(`${readySelector}, ${PASSWORD_FIELD_SELECTOR}`, { timeout: timeoutMs })
        .catch(() => {});
      await page.waitForTimeout(2000);
      if (!(await this.isOnLoginForm(page))) {
        this.onPortalReached?.();
        return page;
      }
      if (attempt > 0) {
        // The sign-in reported success but did not stick. That is a failure
        // for the backoff too: left as a success, every call would sign in
        // again with nothing to slow it down.
        const failure = new Error(
          `Fetch Pet answered ${path} with its login page even after a fresh sign-in`
        );
        this.onSessionSignIn?.(failure);
        throw failure;
      }
      await this.reSignIn();
    }
  }

  /**
   * One re-sign-in at a time. Tool calls share this page, and two of them that
   * both find the session gone must not both fill and submit the form on it.
   */
  private async reSignIn(): Promise<void> {
    if (!this.signingIn) {
      this.signingIn = this.signIn()
        .then(
          () => this.onSessionSignIn?.(null),
          (error: unknown) => {
            const failure = error instanceof Error ? error : new Error(String(error));
            this.onSessionSignIn?.(failure);
            throw failure;
          }
        )
        .finally(() => {
          this.signingIn = null;
        });
    }
    await this.signingIn;
  }

  /**
   * The URL says login, or a password field is VISIBLE: we are signed out. A
   * hidden password input elsewhere in the app must not send a signed-in page
   * through a sign-in that would wait out its whole timeout on a form that is
   * not there.
   */
  private async isOnLoginForm(page: import('playwright').Page): Promise<boolean> {
    if (isLoginUrl(page.url())) return true;
    return page
      .locator(PASSWORD_FIELD_SELECTOR)
      .first()
      .isVisible()
      .catch(() => false);
  }

  async prepareClaimToSubmit(
    petName: string,
    invoiceDate: string,
    invoiceAmount: string,
    providerName: string,
    claimDescription: string,
    invoiceFile?: AttachmentFile,
    medicalRecordsFile?: AttachmentFile
  ): Promise<ClaimSubmissionData> {
    const validationErrors: string[] = [];

    // Navigate to claims page and click "Submit a claim" button. Wait for the
    // page to render (claim cards or the submit button) — signed in.
    const page = await this.openAuthenticated(
      '/claims/active',
      '.claim-card-data-list, button:has-text("Submit a claim"), .filled-btn'
    );

    // Look for "Submit a claim" button to open the modal (it's a teal/filled button)
    const submitClaimButton = await page.$(
      'button.filled-btn:has-text("Submit a claim"), button:has-text("Submit a claim")'
    );
    if (submitClaimButton) {
      await submitClaimButton.click();
      await page.waitForTimeout(2000);
    } else {
      validationErrors.push('Could not find "Submit a claim" button');
      // Return early - no point filling out a form that doesn't exist
      return this.buildClaimResult(
        petName,
        invoiceDate,
        invoiceAmount,
        providerName,
        claimDescription,
        invoiceFile,
        medicalRecordsFile,
        validationErrors
      );
    }

    // Note: petName is used for claim identification but pet selection in the form
    // is typically pre-populated based on the user's account. If the account has
    // multiple pets, the form may default to the first pet regardless of petName.

    // 1. Select primary vet - uses a typeahead input with class rbt-input-main
    const vetInput = await page.$('.rbt-input-main, input[placeholder="Search vets"]');
    if (vetInput) {
      await vetInput.click({ clickCount: 3 }); // Select all
      await vetInput.fill(providerName);
      await page.waitForTimeout(1000);

      // Look for autocomplete dropdown option and click it
      const vetOption = await page.$('[role="listbox"] [role="option"], .rbt-menu [role="option"]');
      if (vetOption) {
        await vetOption.click();
        await page.waitForTimeout(500);
      }
    } else {
      const existingVet = await page.$('.rbt-input-main');
      if (!existingVet) {
        validationErrors.push('Could not find vet selection field');
      }
    }

    // 2. Select diagnosis/reason for visit - uses MuiAutocomplete with "Search diagnoses" placeholder
    //
    // The autocomplete expects diagnosis/condition names (e.g. "Routine treatment",
    // "Heartworm"), NOT medication names (e.g. "Nexgard Plus"). The claim description
    // may contain medication names, so we try multiple search strategies:
    // 1. Individual words from the description (skipping short/common words)
    // 2. Common fallback terms like "routine", "treatment"
    const diagnosisInput = await page.$(
      '.MuiAutocomplete-input, input[placeholder="Search diagnoses"]'
    );

    if (diagnosisInput) {
      // Extract candidate search terms from the claim description
      const stopWords = new Set([
        'a',
        'an',
        'the',
        'for',
        'and',
        'or',
        'of',
        'to',
        'in',
        'on',
        'at',
        'is',
        'it',
        'by',
        'with',
        'from',
        'as',
        'lbs',
        'mg',
        'kg',
        'plus',
        'max',
        'per',
      ]);
      const words = claimDescription
        .replace(/[^a-zA-Z\s]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length > 2 && !stopWords.has(w.toLowerCase()))
        .map((w) => w.toLowerCase());

      // Prioritize medical/condition terms, then fall back to generic terms
      const searchTerms = [...new Set([...words, 'routine', 'treatment'])];

      let diagnosisSelected = false;
      for (const term of searchTerms) {
        if (diagnosisSelected) break;

        await diagnosisInput.click();
        await diagnosisInput.fill(term);
        await page.waitForTimeout(1500);

        const diagOption = await page.$(
          '.MuiAutocomplete-listbox [role="option"], [role="listbox"] [role="option"]'
        );
        if (diagOption) {
          await diagOption.click();
          await page.waitForTimeout(500);
          diagnosisSelected = true;
        } else {
          // Clear the input for next attempt
          await diagnosisInput.fill('');
          await page.waitForTimeout(300);
        }
      }

      if (!diagnosisSelected) {
        validationErrors.push(
          'Could not find a matching diagnosis. Try a simpler description like "routine treatment" or "flea prevention".'
        );
      }
    }

    // 3. Fill in additional details (optional - may be textarea or input)
    const detailsField = await page.$(
      'textarea[placeholder="Describe the visit"], textarea, input[aria-label*="details" i], input[placeholder="Describe the visit"]'
    );
    if (detailsField) {
      await detailsField.fill(
        `Date: ${invoiceDate}, Amount: ${invoiceAmount}. ${claimDescription}`
      );
    }

    // 4. Handle invoice file upload
    if (invoiceFile) {
      const invoiceUpload = await page.$('input[type="file"]');
      if (invoiceUpload) {
        // A payload's bytes go to the browser with the call itself; nothing on
        // disk has to outlive it.
        await invoiceUpload.setInputFiles(invoiceFile);

        // After uploading, an "Upload an invoice" dialog may appear asking for
        // invoice date and amount. Wait for the dialog to appear rather than
        // using a fixed timeout, which could miss slow-loading dialogs.
        const invoiceDateInput = await page
          .waitForSelector('input[placeholder="MM/DD/YYYY"]', { timeout: 5000 })
          .catch(() => null);
        if (invoiceDateInput) {
          // Parse the invoice date to extract month, day, and year.
          // Supports both YYYY-MM-DD (ISO) and MM/DD/YYYY (US) input formats.
          let targetMonth = 0;
          let targetDay = 0;
          let targetYear = 0;
          const isoMatch = invoiceDate.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
          const usMatch = invoiceDate.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
          if (isoMatch) {
            [, targetYear, targetMonth, targetDay] = isoMatch.map(Number);
          } else if (usMatch) {
            [, targetMonth, targetDay, targetYear] = usMatch.map(Number);
          }

          if (targetMonth && targetDay && targetYear) {
            // Use the calendar picker to select the date. keyboard.type() does not
            // work with react-datepicker because clicking the input opens the calendar
            // which intercepts keystrokes. Instead, navigate months and click the day.
            await invoiceDateInput.click();
            await page.waitForTimeout(500);

            // Navigate to the correct month/year by clicking back/forward arrows
            const monthNames = [
              '',
              'January',
              'February',
              'March',
              'April',
              'May',
              'June',
              'July',
              'August',
              'September',
              'October',
              'November',
              'December',
            ];
            const targetLabel = `${monthNames[targetMonth]} ${targetYear}`;

            for (let i = 0; i < 24; i++) {
              const currentLabel = await page
                .$eval('.react-datepicker__current-month', (el) => el.textContent)
                .catch(() => null);
              if (currentLabel === targetLabel) break;

              // Determine direction: parse current month/year to compare
              const currentMatch = currentLabel?.match(/^(\w+)\s+(\d{4})$/);
              if (!currentMatch) {
                validationErrors.push(
                  `Could not parse calendar header "${currentLabel}" while navigating to ${targetLabel}`
                );
                break;
              }
              const currentMonthIdx = monthNames.indexOf(currentMatch[1]);
              const currentYearNum = parseInt(currentMatch[2], 10);
              const currentTotal = currentYearNum * 12 + currentMonthIdx;
              const targetTotal = targetYear * 12 + targetMonth;

              if (targetTotal < currentTotal) {
                const prevBtn = await page.$('.react-datepicker__navigation--previous');
                if (prevBtn) {
                  await prevBtn.click();
                  await page.waitForTimeout(300);
                } else {
                  validationErrors.push('Calendar does not allow navigating further back');
                  break;
                }
              } else {
                const nextBtn = await page.$('.react-datepicker__navigation--next');
                if (nextBtn) {
                  await nextBtn.click();
                  await page.waitForTimeout(300);
                } else {
                  validationErrors.push('Calendar does not allow navigating further forward');
                  break;
                }
              }
            }

            // Click the target day. react-datepicker uses 3-digit zero-padded
            // day classes (e.g., --006 for the 6th, --015 for the 15th).
            const dayPadded = String(targetDay).padStart(3, '0');
            const dayEl = await page.$(
              `.react-datepicker__day--${dayPadded}:not(.react-datepicker__day--outside-month)`
            );
            if (dayEl) {
              await dayEl.click();
              await page.waitForTimeout(500);
            } else {
              validationErrors.push(`Could not find day ${targetDay} in the calendar picker`);
            }
          } else {
            validationErrors.push(
              `Could not parse invoice date "${invoiceDate}". Expected YYYY-MM-DD or MM/DD/YYYY format.`
            );
          }

          // Fill invoice amount
          const amountInput = await page.$('input.invoice-amount');
          if (amountInput) {
            // Strip $ and any whitespace from the amount
            const cleanAmount = invoiceAmount.replace(/[$\s,]/g, '');
            await amountInput.click();
            await amountInput.fill(cleanAmount);
            await page.waitForTimeout(500);
          } else {
            validationErrors.push('Could not find invoice amount field in upload dialog');
          }

          // Click Continue to close the invoice upload dialog
          const continueBtn = await page.$('button:has-text("Continue")');
          if (continueBtn) {
            await continueBtn.click();
            await page.waitForTimeout(2000);
          } else {
            validationErrors.push('Could not find Continue button in invoice upload dialog');
          }
        }
      } else {
        validationErrors.push('Could not find invoice file upload field');
      }
    } else {
      validationErrors.push('Invoice file is required for claim submission');
    }

    // 5. Handle medical records upload (optional)
    if (medicalRecordsFile) {
      const uploadInputs = await page.$$('input[type="file"]');
      if (uploadInputs.length > 1) {
        await uploadInputs[1].setInputFiles(medicalRecordsFile);
        await page.waitForTimeout(1000);
      }
    }

    // After uploading the invoice and clicking Continue, an overlay dialog may appear
    // (e.g., a "generic-dialog" with informational content about the claim process).
    // This dialog sits on top of the claim form and will block the submit button if
    // not dismissed. Detect and dismiss it now, before we return to the caller.
    await this.dismissOverlayDialogs(page);

    // Check for form validation errors (scope to form elements only)
    await page.waitForTimeout(1000);
    const formErrors = await page.$$('.invalid-feedback, .form-error, [class*="field-error"]');
    for (const errorEl of formErrors) {
      const errorText = await errorEl.textContent();
      if (errorText && errorText.trim() && !validationErrors.includes(errorText.trim())) {
        validationErrors.push(errorText.trim());
      }
    }

    return this.buildClaimResult(
      petName,
      invoiceDate,
      invoiceAmount,
      providerName,
      claimDescription,
      invoiceFile,
      medicalRecordsFile,
      validationErrors
    );
  }

  private buildClaimResult(
    petName: string,
    invoiceDate: string,
    invoiceAmount: string,
    providerName: string,
    claimDescription: string,
    invoiceFile: AttachmentFile | undefined,
    medicalRecordsFile: AttachmentFile | undefined,
    validationErrors: string[]
  ): ClaimSubmissionData {
    const invoiceLabel = attachmentLabel(invoiceFile);
    const medicalRecordsLabel = attachmentLabel(medicalRecordsFile);
    // Generate confirmation token
    const confirmationToken = randomBytes(16).toString('hex');

    const claimData: ClaimSubmissionData = {
      petName,
      invoiceDate,
      invoiceAmount,
      providerName,
      claimDescription,
      invoiceFile: invoiceLabel,
      medicalRecordsFile: medicalRecordsLabel,
      isReadyToSubmit: validationErrors.length === 0,
      validationErrors,
      confirmationMessage:
        validationErrors.length === 0
          ? `IMPORTANT: This claim has been prepared but NOT submitted yet.

To submit this claim, call submit_claim with confirmation_token: "${confirmationToken}"

Claim Details:
- Pet: ${petName}
- Invoice Date: ${invoiceDate}
- Amount: ${invoiceAmount}
- Provider: ${providerName}
- Description: ${claimDescription}
${invoiceLabel ? `- Invoice File: ${invoiceLabel}` : ''}
${medicalRecordsLabel ? `- Medical Records: ${medicalRecordsLabel}` : ''}

The user MUST explicitly confirm they want to submit this claim before calling submit_claim.`
          : `Cannot submit claim due to validation errors:\n${validationErrors.join('\n')}`,
    };

    // Store pending claim data for later submission
    if (validationErrors.length === 0) {
      this.pendingClaimData = claimData;
      this.pendingConfirmationToken = confirmationToken;
      this.pendingTokenCreatedAt = Date.now();
    }

    return claimData;
  }

  async submitClaim(confirmationToken: string): Promise<ClaimSubmissionResult> {
    // NOTE: This method assumes the claim form is still open from prepareClaimToSubmit.
    // The browser state (open modal with filled form) must be preserved between calls.
    // If too much time passes, the SPA may close the modal or navigate away, causing
    // the submit button to not be found. The AI agent should call this promptly after
    // receiving user confirmation.
    const page = await this.ensureBrowser();

    // Verify confirmation token matches and hasn't expired
    if (!this.pendingConfirmationToken || this.pendingConfirmationToken !== confirmationToken) {
      return {
        success: false,
        message:
          'Invalid or expired confirmation token. Please call prepare_claim_to_submit first to get a new token.',
      };
    }

    if (
      this.pendingTokenCreatedAt &&
      Date.now() - this.pendingTokenCreatedAt > FetchPetClient.TOKEN_EXPIRY_MS
    ) {
      this.pendingClaimData = null;
      this.pendingConfirmationToken = null;
      this.pendingTokenCreatedAt = null;
      return {
        success: false,
        message:
          'Confirmation token has expired. The claim form may no longer be open. Please call prepare_claim_to_submit again.',
      };
    }

    if (!this.pendingClaimData || !this.pendingClaimData.isReadyToSubmit) {
      return {
        success: false,
        message:
          'No valid claim prepared for submission. Please call prepare_claim_to_submit first.',
      };
    }

    // Record the URL before submission so we can detect a genuine navigation later.
    const urlBeforeSubmit = page.url();

    // Monitor network requests to verify the claim submission POST actually fires.
    // Without this, we can't distinguish between a successful submit and the dialog
    // simply closing (which navigates back to the claims page without a POST).
    let claimPostDetected = false;
    const requestHandler = (request: import('playwright').Request) => {
      if (request.method() === 'POST' && request.url().includes('claim')) {
        claimPostDetected = true;
      }
    };
    page.on('request', requestHandler);

    try {
      // Dismiss any overlay dialogs that may have appeared after prepareClaimToSubmit
      // (e.g., a generic informational MuiDialog). These block the submit button.
      // We handle this in both prepareClaimToSubmit and here as a safety net.
      await this.dismissOverlayDialogs(page);

      // Click the submit button using Playwright's click() with force:true.
      // The claim form is a MuiDialog whose content overflows the viewport —
      // the Submit button sits below the visible scroll area (e.g. at Y=1308 vs
      // viewport height 1080). Playwright's normal click() times out because the
      // MuiDialog-container MuiDialog-scrollPaper div intercepts pointer events.
      // Using force:true bypasses actionability checks while dispatching proper
      // mouse events that React's synthetic event system can detect.
      //
      // IMPORTANT: Match "Submit" but not "Submit a claim" (the background button).
      let clicked = false;
      try {
        const submitBtn = page.locator(
          '.MuiDialog-root button.filled-btn:has-text("Submit"):not(:has-text("Submit a claim"))'
        );
        if ((await submitBtn.count()) > 0) {
          await submitBtn.first().click({ force: true, timeout: 5000 });
          clicked = true;
        }
      } catch {
        // Fall through to the fallback below
      }

      // Fallback: use page.evaluate with JS click if Playwright's click fails
      if (!clicked) {
        clicked = await this.clickButtonInDialog(page, '.MuiDialog-root button.filled-btn');
      }

      if (!clicked) {
        return {
          success: false,
          message: 'Could not find submit button in the claim dialog',
        };
      }

      // After clicking Submit, a confirmation dialog may appear (e.g., "Medical records
      // required to process your claim") with "Go Back" and "Submit anyway" buttons.
      // This is a second MuiDialog that overlays the claim form and intercepts pointer events.
      // Use waitForSelector to detect presence only — we don't use the returned
      // element handle to click because this confirmation dialog may also have
      // overlay interception issues. Instead, click via page.evaluate.
      const submitAnywayButton = await page
        .waitForSelector('button:has-text("Submit anyway")', { timeout: 5000 })
        .catch(() => null);
      if (submitAnywayButton) {
        // Click via page.evaluate with text matching since :has-text() is a
        // Playwright selector not supported by document.querySelector.
        await page.evaluate(() => {
          const buttons = Array.from(document.querySelectorAll('button'));
          for (const btn of buttons) {
            if (btn.textContent?.includes('Submit anyway')) {
              btn.scrollIntoView({ block: 'center' });
              btn.click();
              break;
            }
          }
        });
      }

      await page.waitForTimeout(3000);

      // Check for success confirmation
      const successMessage = await page.$(
        '.success, [class*="success"], [class*="confirmation"], [role="alert"]:has-text("success")'
      );

      if (successMessage) {
        const successText = await successMessage.textContent();

        // Try to extract claim ID or confirmation number
        let claimId: string | undefined;
        const claimIdMatch = successText?.match(/claim[:\s#]*([A-Z0-9-]+)/i);
        if (claimIdMatch) {
          claimId = claimIdMatch[1];
        }

        // Clear pending data
        this.pendingClaimData = null;
        this.pendingConfirmationToken = null;
        this.pendingTokenCreatedAt = null;

        return {
          success: true,
          message: successText || 'Claim submitted successfully',
          claimId,
          confirmationNumber: claimId,
        };
      }

      // Check for error (use specific selectors to avoid false positives from layout classes)
      const errorMessage = await page.$('.error-text, [role="alert"]:not(:has-text("success"))');
      if (errorMessage) {
        const errorText = (await errorMessage.textContent())?.trim();
        if (errorText) {
          return {
            success: false,
            message: `Submission failed: ${errorText}`,
          };
        }
      }

      // Fallback: check if a claim POST was detected AND the URL changed.
      // Previously this only checked that the URL contained "claims" without "new"
      // or "submit", but the URL is already /claims/active before submission, so
      // that was always a false positive. Now we require both a network POST and
      // a genuine URL change from the pre-submit URL.
      const currentUrl = page.url();
      if (claimPostDetected && currentUrl !== urlBeforeSubmit) {
        // Clear pending data
        this.pendingClaimData = null;
        this.pendingConfirmationToken = null;
        this.pendingTokenCreatedAt = null;

        return {
          success: true,
          message: 'Claim appears to have been submitted successfully (redirected to claims page)',
        };
      }

      // If we got here, the submit didn't produce a visible success/error and no
      // claim POST was detected — the click likely hit the wrong element or the
      // form was dismissed without submitting.
      if (!claimPostDetected) {
        return {
          success: false,
          message:
            'No claim submission request was detected. The form may have closed without submitting. Please call prepare_claim_to_submit to try again.',
        };
      }

      return {
        success: false,
        message: 'Could not confirm claim submission. Please check your claims list.',
      };
    } finally {
      page.off('request', requestHandler);
    }
  }

  async getClaims(): Promise<Claim[]> {
    const allClaims: Claim[] = [];

    // 1. Get active claims from the Active tab
    const page = await this.openAuthenticated(
      '/claims/active',
      '.claim-card-data-list, .no-claims, .claims-empty'
    );

    const activeClaims = await this.extractClaimsFromPage(page, 'pending');
    allClaims.push(...activeClaims);

    // 2. Get historical claims from the History tab
    await this.openAuthenticated(
      '/claims/closed',
      '.claims-coverage-container, .claim-number-closed, .no-claims'
    );

    // Click "View all" to expand beyond the default 3 most recent claims per pet
    const viewAllLinks = await page.$$('.view-all-label .cursor-pointer, .view-all-label span');
    for (const link of viewAllLinks) {
      await link.click();
      await page.waitForTimeout(1000);
    }

    const historicalClaims = await this.extractHistoricalClaimsFromPage(page);
    allClaims.push(...historicalClaims);

    return allClaims;
  }

  /**
   * Extract claims from the History tab's table layout.
   * History uses .claim-number-closed, .closed-claim-price, .claims-history-title
   * which is completely different from the Active tab's .claim-card-data-list structure.
   */
  private async extractHistoricalClaimsFromPage(page: import('playwright').Page): Promise<Claim[]> {
    return page.evaluate(() => {
      const claims: Array<{
        claimId: string;
        petName: string;
        claimDate: string;
        claimAmount: string;
        status: string;
        description?: string;
      }> = [];

      // Each pet has a container with .claims-history-title for the pet name
      // followed by rows of claims with .claim-number-closed and .closed-claim-price
      const containers = Array.from(document.querySelectorAll('.claims-coverage-container'));

      for (const container of containers) {
        const petNameEl = container.querySelector('.claims-history-title');
        const petName = petNameEl?.textContent?.trim() || 'Unknown Pet';

        // Each claim row has .claim-number-closed elements (claim ID and date)
        // and .closed-claim-price for the amount
        const claimNumbers = container.querySelectorAll('.claim-number-closed');
        const claimPrices = container.querySelectorAll('.closed-claim-price');

        // Claim numbers come in pairs: [claimId, date, claimId, date, ...]
        for (let i = 0; i < claimNumbers.length; i += 2) {
          const claimIdText = claimNumbers[i]?.textContent?.trim() || '';
          const dateText = claimNumbers[i + 1]?.textContent?.trim() || '';
          const priceIndex = Math.floor(i / 2);
          const amount = claimPrices[priceIndex]?.textContent?.trim() || '';

          // Clean claim ID (remove # prefix)
          const cleanClaimId = claimIdText.replace('#', '');

          claims.push({
            claimId: cleanClaimId || `history-${priceIndex}`,
            petName,
            claimDate: dateText,
            claimAmount: amount,
            status: 'closed',
          });
        }
      }

      return claims;
    });
  }

  /**
   * Download a document by clicking its link, which opens a popup with a blob: iframe.
   * Fetches the blob data from the popup and saves it to disk.
   */
  private async downloadDocumentFromPopup(
    page: import('playwright').Page,
    selector: string,
    filePrefix: string
  ): Promise<{ localPath?: string; summary?: string }> {
    try {
      const descEl = await page.$(selector);
      if (!descEl) {
        return { summary: `Document link not found` };
      }

      // Click the parent .cursor-pointer container to trigger the popup
      const parent = await descEl.evaluateHandle((el) => el.closest('.cursor-pointer'));
      if (!parent) {
        return { summary: `Document container not found` };
      }

      // Listen for new popup page before clicking
      const popupPromise = page.context().waitForEvent('page', { timeout: 15000 });
      await (parent as import('playwright').ElementHandle<Element>).click();
      const popup = await popupPromise;

      // Wait for the popup to load its content
      await popup.waitForLoadState('domcontentloaded').catch(() => {});
      await popup.waitForTimeout(3000);

      // The popup contains an <iframe> with a blob: URL pointing to the PDF
      const blobData = await popup.evaluate(async () => {
        const iframe = document.querySelector('iframe');
        if (!iframe?.src) return null;

        const response = await fetch(iframe.src);
        const blob = await response.blob();
        const buffer = await blob.arrayBuffer();
        // Convert to base64 for transfer back to Node.js
        const bytes = new Uint8Array(buffer);
        let binary = '';
        for (let i = 0; i < bytes.length; i++) {
          binary += String.fromCharCode(bytes[i]);
        }
        return { base64: btoa(binary), type: blob.type, size: blob.size };
      });

      // Close the popup
      await popup.close();

      if (!blobData) {
        return { summary: 'Document popup opened but no PDF content found' };
      }

      // Save the blob to disk
      const ext = blobData.type.includes('pdf') ? 'pdf' : 'bin';
      const filePath = join(this.config.downloadDir, `${filePrefix}_${Date.now()}.${ext}`);
      const buffer = Buffer.from(blobData.base64, 'base64');
      writeFileSync(filePath, buffer);

      return {
        localPath: filePath,
        summary: `Downloaded (${Math.round(blobData.size / 1024)}KB) to: ${filePath}`,
      };
    } catch (error) {
      return {
        summary: `Document download failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  async getClaimDetails(claimId: string): Promise<ClaimDetails> {
    const page = await this.ensureBrowser();

    // Determine if this is a history claim (numeric ID like "006207086") or active claim
    const isHistoryClaim = /^\d+$/.test(claimId);

    if (isHistoryClaim) {
      // For history claims, navigate to history tab and click the matching "Details" button
      await this.openAuthenticated(
        '/claims/closed',
        '.claims-coverage-container, .claim-number-closed'
      );

      // Find the claim row matching this ID and click its Details button
      const claimNumber = `#${claimId}`;
      const clicked = await page.evaluate((targetId) => {
        const claimNums = document.querySelectorAll('.claim-number-closed');
        for (let i = 0; i < claimNums.length; i++) {
          if (claimNums[i].textContent?.trim() === targetId) {
            // The Details button is in the sibling .right-box of the parent flex container
            const row = claimNums[i].closest('.d-flex.align-items-center');
            const detailsBtn = row?.querySelector('.closed-claim-details-popup');
            if (detailsBtn instanceof HTMLElement) {
              detailsBtn.click();
              return true;
            }
          }
        }
        return false;
      }, claimNumber);

      if (!clicked) {
        return {
          claimId,
          petName: '',
          claimDate: '',
          claimAmount: '',
          status: '',
          error: `Could not find historical claim ${claimId} on the claims page`,
        };
      }

      await page.waitForSelector('.MuiDialog-root.generic-dialog', { timeout: 5000 });
      await page.waitForTimeout(1000);
    } else {
      // For active claims, navigate to active tab and click "See summary"
      await this.openAuthenticated('/claims/active', '.claim-card-data-list');

      let foundModal = false;

      // Try to match by content from generated claimId (e.g. "claim-0-nova-lameness")
      const searchTerms = claimId
        .replace(/^claim-\d+-/, '')
        .replace(/-/g, ' ')
        .trim();

      const claimCards = await page.$$('.claim-card-data-list');

      if (searchTerms && searchTerms !== 'unknown') {
        for (const card of claimCards) {
          const cardText = ((await card.textContent()) || '').toLowerCase();
          if (cardText.includes(searchTerms.toLowerCase())) {
            const seeSummaryLink = await card.$('.details-link');
            if (seeSummaryLink) {
              await seeSummaryLink.click();
              await page.waitForSelector('.MuiDialog-root.generic-dialog', { timeout: 5000 });
              await page.waitForTimeout(1000);
              foundModal = true;
              break;
            }
          }
        }
      }

      if (!foundModal) {
        return {
          claimId,
          petName: '',
          claimDate: '',
          claimAmount: '',
          status: '',
          error: `Could not find active claim matching "${claimId}" on the claims page`,
        };
      }
    }

    // Extract claim details from the MuiDialog popup
    // Both active and history popups use MuiDialog-root.generic-dialog
    const details = await page.evaluate(() => {
      const dialog = document.querySelector('.MuiDialog-root.generic-dialog .MuiDialog-paper');
      if (!dialog) return null;

      const text = dialog.textContent || '';

      // Claim ID: either "CLAIM #006207086" (history) or "#006271662" (active)
      const claimIdMatch = text.match(/#(\d+)/);

      // Pet name: use DOM selectors for reliable extraction
      // Active popup: "Nova's claim" in .fw-700 title
      // History popup: <span class="claim-id-number" title="Nova">Nova</span> under Pet label
      let petName: string | undefined;
      const petIdEl = dialog.querySelector('.claim-part');
      if (petIdEl?.textContent?.trim() === 'Pet') {
        // History popup: pet name is in the next sibling's .claim-id-number
        const petValueEl = petIdEl.parentElement?.querySelector('.claim-id-number');
        petName = petValueEl?.textContent?.trim() || petValueEl?.getAttribute('title') || undefined;
      }
      if (!petName) {
        // Active popup: "Nova's claim" or "Mr Whiskers's claim" pattern
        const petMatch = text.match(/(.+?)'s claim/i);
        petName = petMatch?.[1];
      }

      // Status: "Status: Approved" (active) or "approved" in message (history)
      const statusEl = dialog.querySelector('.status-text.status');
      let status = statusEl?.textContent?.trim().toLowerCase();
      if (!status) {
        if (text.includes('approved')) status = 'approved';
        else if (text.includes('denied')) status = 'denied';
        else status = 'unknown';
      }

      // Reason for visit (active popup only)
      const reasonMatch = text.match(/Reason for visit\s*([^\n]+)/i);

      // Date: "Date of visit 01/19/2026" (active) or "Invoice date 12/31/2025" (history)
      const dateMatch =
        text.match(/Date of visit\s*(\d{1,2}\/\d{1,2}\/\d{4})/i) ||
        text.match(/Invoice date\s*(\d{1,2}\/\d{1,2}\/\d{4})/i) ||
        text.match(/(\d{1,2}\/\d{1,2}\/\d{4})/);

      // Amount: "Payout $94.88" (active) or "Invoice amount $876.71" (history)
      const payoutEl = dialog.querySelector('.claim-invoice-details.fw-700');
      let claimAmount = payoutEl?.textContent?.trim();
      if (!claimAmount) {
        const amountEl = dialog.querySelector('.claim-value');
        claimAmount = amountEl?.textContent?.trim();
      }
      if (!claimAmount) {
        const amountMatch = text.match(/\$[\d,.]+/);
        claimAmount = amountMatch?.[0];
      }

      // Policy number (history popup)
      const policyMatch = text.match(/#(WAG\w+-\d+)/);

      // List all document types available
      const docElements = Array.from(dialog.querySelectorAll('.claims-record-description'));
      const documents: string[] = [];
      for (const doc of docElements) {
        const docName = doc.textContent?.trim();
        if (docName) documents.push(docName);
      }

      return {
        claimId: claimIdMatch?.[1] || 'unknown',
        petName: petName || 'Unknown Pet',
        claimDate: dateMatch?.[1] || '',
        claimAmount: claimAmount || '',
        status,
        description: reasonMatch?.[1]?.trim(),
        policyNumber: policyMatch ? `#${policyMatch[1]}` : undefined,
        documents,
      };
    });

    if (!details) {
      return {
        claimId,
        petName: 'Unknown Pet',
        claimDate: '',
        claimAmount: '',
        status: 'unknown',
      };
    }

    // Download documents from the popup.
    // Fetch Pet opens documents in a new popup tab with a blob: URL inside an iframe.
    // We click the document link, wait for the popup, fetch the blob, and save to disk.
    let localEobPath: string | undefined;
    let eobSummary: string | undefined;
    let localInvoicePath: string | undefined;
    let invoiceSummary: string | undefined;

    const dialogSelector = '.MuiDialog-root.generic-dialog .MuiDialog-paper';

    // Download EOB if listed in documents
    if (details.documents.includes('Explanation of Benefits')) {
      const result = await this.downloadDocumentFromPopup(
        page,
        `${dialogSelector} .claims-record-description:text("Explanation of Benefits")`,
        `eob_${details.claimId.replace(/[^a-zA-Z0-9]/g, '')}`
      );
      localEobPath = result.localPath;
      eobSummary = result.summary;
    }

    // Download first Invoice if listed in documents
    if (details.documents.includes('Invoice')) {
      const result = await this.downloadDocumentFromPopup(
        page,
        `${dialogSelector} .claims-record-description:text-is("Invoice")`,
        `invoice_${details.claimId.replace(/[^a-zA-Z0-9]/g, '')}`
      );
      localInvoicePath = result.localPath;
      invoiceSummary = result.summary;
    }

    // Close the dialog
    const closeButton = await page.$(
      `${dialogSelector} .simple-dialog-close-icon, ${dialogSelector} img[alt="img"], ${dialogSelector} img[alt="Close"]`
    );
    if (closeButton) {
      await closeButton.click();
      await page.waitForTimeout(500);
    }

    return {
      claimId: details.claimId,
      petName: details.petName,
      claimDate: details.claimDate,
      claimAmount: details.claimAmount,
      status: details.status,
      description: details.description,
      policyNumber: details.policyNumber,
      eobSummary,
      invoiceSummary,
      localEobPath,
      localInvoicePath,
    };
  }

  async getCurrentUrl(): Promise<string> {
    const page = await this.ensureBrowser();
    return page.url();
  }

  async close(): Promise<void> {
    if (this.browser) {
      // Close only what we created. A shared browser belongs to the host and may
      // still be serving good-eggs or pointsyeah contexts.
      if (this.ownsBrowser) await this.browser.close();
      else await this.context?.close();
      this.browser = null;
      this.context = null;
      this.page = null;
      this.isInitialized = false;
    }
  }

  getConfig(): FetchPetConfig {
    return this.config;
  }
}

export type ClientFactory = () => IFetchPetClient;

/**
 * Callback invoked when a login attempt fails.
 *
 * A failure is not final — the next tool call tries again (see
 * `startBackgroundLogin`) — so a host that renders this as "degraded" should
 * also take `LoginRecoveredCallback` to un-render it.
 *
 * @param error The error that caused login to fail
 */
export type LoginFailedCallback = (error: Error) => void;

/** Callback invoked when a login attempt succeeds after an earlier one failed. */
export type LoginRecoveredCallback = () => void;

export interface CreateMCPServerOptions {
  version: string;
  /** The clock the sign-in backoff reads. Tests inject one. */
  now?: () => number;
}

/**
 * Sign-in backoff. The first failure is retried by the very next call — a
 * container that lost one race at boot should not make anyone wait — but each
 * failure after that doubles the quiet period, from one minute to fifteen.
 * Without it every tool call against a failing login is a fresh sign-in at
 * Fetch, and a run of agent retries reads, from Fetch's side, exactly like
 * the credential stuffing its bot defences exist to stop.
 */
export const LOGIN_BACKOFF_BASE_MS = 60_000;
export const LOGIN_BACKOFF_MAX_MS = 15 * 60_000;

/** How long to wait before the next sign-in after `failures` in a row. */
export function loginBackoffMs(failures: number): number {
  if (failures <= 1) return 0;
  return Math.min(LOGIN_BACKOFF_BASE_MS * 2 ** (failures - 2), LOGIN_BACKOFF_MAX_MS);
}

export function createMCPServer(options: CreateMCPServerOptions) {
  const server = new Server(
    {
      name: 'fetchpet-mcp-server',
      version: options.version,
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

  // Track active client for cleanup
  let activeClient: IFetchPetClient | null = null;

  // The login attempt that is in flight, or the one that succeeded. Null means
  // no attempt is running — including after a failed one, which is the whole
  // point: a login failure is retried, not cached for the life of the process.
  let loginAttempt: Promise<IFetchPetClient> | null = null;
  let lastLoginError: Error | null = null;
  let onLoginFailed: LoginFailedCallback | null = null;
  let onLoginRecovered: LoginRecoveredCallback | null = null;
  const now = options.now ?? Date.now;
  // Sign-in failures in a row, boot and re-sign-in alike, and when the next
  // attempt may run. See loginBackoffMs.
  let consecutiveFailures = 0;
  let nextAttemptAt = 0;
  const noteFailure = () => {
    consecutiveFailures += 1;
    nextAttemptAt = now() + loginBackoffMs(consecutiveFailures);
  };
  const noteSuccess = () => {
    consecutiveFailures = 0;
    nextAttemptAt = 0;
  };

  /**
   * Create the client instance (but don't initialize/login yet)
   */
  const createClient = (): IFetchPetClient => {
    const username = process.env.FETCHPET_USERNAME;
    const password = process.env.FETCHPET_PASSWORD;
    const headless = process.env.HEADLESS !== 'false';
    const timeout = parseInt(process.env.TIMEOUT || '30000', 10);
    const downloadDir = process.env.FETCHPET_DOWNLOAD_DIR || '/tmp/fetchpet-downloads';

    if (!username || !password) {
      throw new Error(
        'FETCHPET_USERNAME and FETCHPET_PASSWORD environment variables must be configured'
      );
    }

    activeClient = new FetchPetClient({
      username,
      password,
      headless,
      timeout,
      downloadDir,
    });
    return activeClient;
  };

  /**
   * One login attempt, from a fresh client.
   *
   * A failed attempt leaves nothing behind: the half-initialized client is
   * closed and discarded and `loginAttempt` is cleared, so the next caller
   * starts over from a clean browser context rather than inheriting a page
   * parked on the login form.
   */
  const attemptLogin = (): Promise<IFetchPetClient> => {
    const remember = (error: unknown): Error => {
      const failure = error instanceof Error ? error : new Error(String(error));
      lastLoginError = failure;
      return failure;
    };

    // createClient() THROWS on missing credentials rather than rejecting, and
    // every failure has to leave through one door: remembered, reported, and
    // retryable. A caller that fixes the environment and calls again gets a real
    // attempt instead of a promise nobody reported.
    let client: IFetchPetClient;
    try {
      client = createClient();
    } catch (error) {
      const failure = remember(error);
      noteFailure();
      onLoginFailed?.(failure);
      return Promise.reject(failure);
    }

    // Declared before the callback below reads it, so no refactor of when the
    // callback fires can meet it uninitialised.
    let attempt: Promise<IFetchPetClient> | null = null;

    // A session Fetch drops later is signed back into by the client itself;
    // its outcome reports through the same door as this attempt's. A failed
    // re-sign-in also retires the client, so the next call comes back through
    // attemptLogin and the backoff, instead of re-signing-in on every call.
    if (client instanceof FetchPetClient) {
      client.onSessionSignIn = (error) => {
        if (error) {
          lastLoginError = error;
          noteFailure();
          if (loginAttempt === attempt) loginAttempt = null;
          if (activeClient === client) activeClient = null;
          void client.close().catch(() => {});
          onLoginFailed?.(error);
        } else if (lastLoginError) {
          lastLoginError = null;
          onLoginRecovered?.();
        }
      };
      // Only a page actually read signed in resets the backoff.
      client.onPortalReached = noteSuccess;
    }

    attempt = client
      .initialize()
      .then(() => {
        if (lastLoginError) {
          lastLoginError = null;
          onLoginRecovered?.();
        }
        return client;
      })
      .catch(async (error: unknown) => {
        const failure = remember(error);
        noteFailure();
        loginAttempt = null;
        if (activeClient === client) {
          activeClient = null;
        }
        await client.close().catch(() => {});
        onLoginFailed?.(failure);
        throw failure;
      });

    loginAttempt = attempt;
    return attempt;
  };

  /**
   * Start the login in the background, so the first real tool call does not also
   * pay for a cold browser and a full sign-in.
   *
   * @param onFailed Callback invoked when an attempt fails. The server stays
   *   usable: the next tool call retries. A host with other servers on board
   *   should mark this one degraded rather than exit.
   * @param onRecovered Callback invoked when an attempt succeeds after a failure
   *   — the signal that clears the degraded mark the failure set.
   */
  const startBackgroundLogin = (
    onFailed?: LoginFailedCallback,
    onRecovered?: LoginRecoveredCallback
  ): void => {
    onLoginFailed = onFailed || null;
    onLoginRecovered = onRecovered || null;

    if (loginAttempt) {
      // Already started
      return;
    }

    // Nothing awaits this until the first tool call, and a rejection nobody is
    // listening to is an unhandled rejection. The failure is reported through
    // onFailed and remembered by attemptLogin; swallow it here.
    void attemptLogin().catch(() => {});
  };

  /**
   * Get a client that is ready to use (login completed).
   *
   * Waits for the background login if one is running, and starts one if none is
   * — including after an earlier attempt failed. That retry is what keeps a
   * transient boot failure, or a login form that changed and was fixed upstream,
   * from disabling this server until the container is redeployed.
   */
  const getReadyClient = async (): Promise<IFetchPetClient> => {
    if (!loginAttempt && lastLoginError && now() < nextAttemptAt) {
      // Inside the backoff: answer with the last failure, and touch nothing.
      const wait = Math.ceil((nextAttemptAt - now()) / 1000);
      throw new Error(
        `Login failed: ${lastLoginError.message} (${consecutiveFailures} sign-in failures in a row; the next attempt is allowed in ${wait}s — retry after that)`
      );
    }
    try {
      return await (loginAttempt ?? attemptLogin());
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      // An instruction to the caller, not a promise about this process: a host
      // that treats a failed login as fatal (the standalone image does) may be
      // on its way down, and the retry then belongs to its replacement.
      throw new Error(`Login failed: ${failure.message} (retry the call)`);
    }
  };

  const registerHandlers = async (server: Server, clientFactory?: ClientFactory) => {
    // Use provided factory or create our managed client getter
    const factory = clientFactory || (() => activeClient || createClient());

    // Create tools with a special async getter that waits for background login
    const registerTools = createRegisterTools(factory, getReadyClient);
    registerTools(server);
  };

  const cleanup = async () => {
    if (activeClient) {
      await activeClient.close();
      activeClient = null;
    }
    // Reset login state
    loginAttempt = null;
    lastLoginError = null;
    noteSuccess();
  };

  return { server, registerHandlers, cleanup, startBackgroundLogin };
}
