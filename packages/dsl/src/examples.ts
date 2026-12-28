import employeeOnboarding from '../examples/employee_onboarding.json' with { type: 'json' };
import expenseReimbursement from '../examples/expense_reimbursement.json' with { type: 'json' };
import leaveRequest from '../examples/leave_request.json' with { type: 'json' };

/** Bundled example definitions (seeded for every tenant, offered as templates in the designer). */
export const EXAMPLE_DEFINITIONS: readonly unknown[] = [leaveRequest, employeeOnboarding, expenseReimbursement];
