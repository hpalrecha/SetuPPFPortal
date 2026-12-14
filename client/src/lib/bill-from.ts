// Company billing change: Plus Nine One Inc -> PLUSNINEONE TECH FILMS PRIVATE LIMITED.
// Job cards store a Bill From snapshot, so older cards still carry the old company.
// Only a card invoiced before 15 Oct 2026 keeps the old company. Pending cards and cards
// invoiced on or after that date show the new name and GSTIN, even with an ST/ number.
// Partner-billed cards are never touched. The address is unchanged.
const OLD_COMPANY_GSTIN = "29AMIPP3288M1Z6";
const CUTOVER = new Date("2026-10-15T00:00:00+05:30").getTime();

type InvoiceState = {
  salesInvoiceNumber?: string | null;
  invoiceRaisedAt?: string | Date | null;
  paymentSettledAt?: string | Date | null;
};

function invoicedBeforeCutover(card: InvoiceState): boolean {
  const invoice = String(card.salesInvoiceNumber || "").trim().toUpperCase();
  // P91TFPL/ is the new company's own numbering.
  if (invoice.startsWith("P91TFPL/")) return false;
  const raised = card.invoiceRaisedAt || card.paymentSettledAt;
  // An invoice number with no date is a legacy completed invoice.
  if (!raised) return invoice !== "";
  return new Date(raised).getTime() < CUTOVER;
}

export function displayBillFrom(billFrom: any, card?: InvoiceState | null): any {
  if (billFrom?.gstin !== OLD_COMPANY_GSTIN || invoicedBeforeCutover(card || {})) return billFrom;
  return {
    ...billFrom,
    name: "PLUSNINEONE TECH FILMS PRIVATE LIMITED",
    gstin: "29AARCP2619L1ZQ",
  };
}
