import { supabase } from '@/integrations/supabase/client';

/** Member loans must be repaid within this many months of approval. */
export const MEMBER_LOAN_TERM_MONTHS = 3;

const addMonths = (base: Date, months: number) => {
  const d = new Date(base);
  d.setMonth(d.getMonth() + months);
  return d;
};

/** Effective repayment deadline: 3 months after approval (falls back to stored due_date). */
export function memberLoanDeadline(loan: any): Date | null {
  if (loan?.approved_at) {
    const a = new Date(loan.approved_at);
    if (!isNaN(a.getTime())) return addMonths(a, MEMBER_LOAN_TERM_MONTHS);
  }
  if (loan?.due_date) {
    const d = new Date(loan.due_date);
    if (!isNaN(d.getTime())) return d;
  }
  return null;
}

/** Due date string (YYYY-MM-DD) to store when a loan gets approved now. */
export function memberLoanDueDateFromNow(): string {
  return addMonths(new Date(), MEMBER_LOAN_TERM_MONTHS).toISOString().split('T')[0];
}

export function isMemberLoanPastDeadline(loan: any, now: Date = new Date()): boolean {
  if (loan?.status !== 'approved') return false;
  const approved = Number(loan.approved_amount || 0);
  const repaid = Number(loan.repaid_amount || 0);
  if (approved <= 0 || repaid >= approved) return false;
  const deadline = memberLoanDeadline(loan);
  if (!deadline) return false;
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  return deadline < today;
}

/**
 * For every approved member loan past its 3-month deadline, withdraw the
 * remaining amount from the member's own balance (an approved negative
 * deposit row — the same record a manual withdrawal creates) and close the
 * loan as defaulted. Admin only. Returns how many loans were processed.
 */
export async function processOverdueMemberLoans(loanRows?: any[]): Promise<number> {
  let rows = loanRows;
  if (!rows) {
    const { data, error } = await supabase.from('member_loans').select('*').eq('status', 'approved');
    if (error) throw error;
    rows = data || [];
  }
  const overdue = rows.filter(l => isMemberLoanPastDeadline(l));
  let processed = 0;

  for (const loan of overdue) {
    const approved = Number(loan.approved_amount || 0);
    const repaid = Number(loan.repaid_amount || 0);
    const remaining = Math.max(0, approved - repaid);
    if (remaining <= 0) continue;

    // Claim the loan first (only if still 'approved') so it can never be withdrawn twice.
    const { data: claimed, error: claimErr } = await supabase
      .from('member_loans')
      .update({ status: 'repaid', repaid_amount: approved, defaulted: true })
      .eq('id', loan.id)
      .eq('status', 'approved')
      .select('id');
    if (claimErr) throw claimErr;
    if (!claimed || claimed.length === 0) continue;

    const { error: wdErr } = await supabase.from('deposits').insert({
      member_id: loan.member_id,
      amount: -remaining,
      payment_method: 'loan auto-withdraw',
      transaction_number: `LOAN-${String(loan.id).slice(0, 8).toUpperCase()}`,
      month_year: new Date().toISOString().split('T')[0],
      status: 'approved',
    });
    if (wdErr) {
      // Roll the loan back so it is retried next time.
      await supabase
        .from('member_loans')
        .update({ status: 'approved', repaid_amount: repaid, defaulted: false })
        .eq('id', loan.id);
      throw wdErr;
    }
    processed++;
  }
  return processed;
}
