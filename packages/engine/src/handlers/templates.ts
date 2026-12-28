/**
 * Email templates referenced by `"template": "<name>"` in definitions. Subjects/bodies use the same
 * ${$.input.x} interpolation as the rest of the DSL (no code execution).
 */
export const EMAIL_TEMPLATES: Record<string, { subject: string; body: string }> = {
  leave_approved: {
    subject: 'Your leave request was approved',
    body: 'Hi,\n\nYour leave request for ${$.input.days} day(s) starting ${$.input.start_date} was approved.\n\n— FlowForge',
  },
  leave_rejected: {
    subject: 'Your leave request was not approved',
    body: 'Hi,\n\nYour leave request for ${$.input.days} day(s) was rejected.\n\n— FlowForge',
  },
  welcome: {
    subject: 'Welcome aboard, ${$.input.name}!',
    body: 'Hi ${$.input.name},\n\nYour accounts and laptop are being prepared. See you on ${$.input.start_date}.\n\n— FlowForge',
  },
  expense_paid: {
    subject: 'Expense reimbursed',
    body: 'Hi,\n\nYour expense at ${$.vars.expense.merchant} (${$.vars.expense.total_amount} ${$.vars.expense.currency}) has been paid.\n\n— FlowForge',
  },
  expense_rejected: {
    subject: 'Expense rejected',
    body: 'Hi,\n\nYour expense claim was rejected.\n\n— FlowForge',
  },
  escalation: {
    subject: 'Escalated to you: ${title}',
    body: 'A task waiting longer than its SLA was escalated to you: ${title}.\nOpen your FlowForge inbox to decide.',
  },
};
