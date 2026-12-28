import { expect, test, type Page } from '@playwright/test';

/**
 * Phase 7 acceptance: design + publish a leave workflow, submit leave as an employee, approve it
 * from the manager's inbox, and see the instance COMPLETED.
 */
const PASSWORD = process.env.E2E_PASSWORD ?? 'flowforge123';
const KEY = `leave_e2e_${Date.now().toString(36)}`;
const NAME = `Leave E2E ${KEY.slice(-5)}`;
let instanceUrl = '';

async function login(page: Page, email: string): Promise<void> {
  await page.goto('/');
  await page.getByLabel('Tenant').fill('acme');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByTestId('current-user')).toBeVisible();
}

test.describe.serial('leave approval end-to-end', () => {
  test('designer loads the template, edits a step, and publishes', async ({ page }) => {
    await login(page, 'designer@acme.test');
    await page.getByRole('link', { name: 'Designer' }).click();
    await page.getByLabel('Template').selectOption('leave_request');
    await expect(page.getByTestId('node-manager_approval')).toBeVisible();
    await page.getByLabel('Key').fill(KEY);
    await page.getByLabel('Name').fill(NAME);

    await page.getByTestId('node-manager_approval').click();
    await page.getByLabel('title', { exact: true }).fill('Approve leave (E2E)');
    await expect(page.getByTestId('validation-summary')).toHaveText('✓ valid');

    // break it on purpose: live validation flags the node, publishing is blocked
    await page.getByLabel('on "rejected" go to').selectOption('');
    await expect(page.getByTestId('validation-summary')).toContainText('problem');
    await expect(page.getByRole('button', { name: 'Publish' })).not.toBeEnabled();
    await page.getByLabel('on "rejected" go to').selectOption('notify_rejected');
    await expect(page.getByTestId('validation-summary')).toHaveText('✓ valid');

    await page.getByRole('button', { name: 'Publish' }).click();
    await expect(page.getByTestId('status-badge').first()).toHaveText('PUBLISHED');
  });

  test('employee submits a leave request', async ({ page }) => {
    await login(page, 'employee@acme.test');
    await page.getByRole('link', { name: 'Start workflow' }).click();
    await page.getByRole('button', { name: new RegExp(NAME) }).click();
    await page.getByLabel('Employee email').fill('employee@acme.test');
    await page.getByLabel('Days').fill('2');
    await page.getByLabel('Start date').fill('2026-12-21');
    await page.getByRole('button', { name: `Start ${NAME}` }).click();
    await expect(page).toHaveURL(/#\/instances\/[0-9a-f-]{36}$/);
    instanceUrl = page.url();
    await expect(page.getByTestId('instance-status')).toHaveText('WAITING', { timeout: 30_000 });
  });

  test('manager approves from the inbox', async ({ page }) => {
    await login(page, 'manager@acme.test');
    const card = page.getByRole('article', { name: 'Approve leave (E2E)' }).first();
    await expect(card).toBeVisible({ timeout: 30_000 });
    await card.getByLabel('Comment').fill('Enjoy your break');
    await card.getByRole('button', { name: 'approved' }).click();
    await expect(page.getByRole('article', { name: 'Approve leave (E2E)' })).toHaveCount(0);
  });

  test('employee sees the instance COMPLETED with its timeline', async ({ page }) => {
    await login(page, 'employee@acme.test');
    await page.goto(instanceUrl.replace(/^https?:\/\/[^/]+/, ''));
    await expect(page.getByTestId('instance-status')).toHaveText('COMPLETED', { timeout: 30_000 });
    await expect(page.getByTestId('timeline')).toContainText('deduct_balance');
    await expect(page.getByTestId('timeline')).toContainText('notify_payroll');
  });
});
