// Company billing change: Plus Nine One Inc -> PLUSNINEONE TECH FILMS PRIVATE LIMITED.
// Job cards store a Bill From snapshot, so older cards still carry the old company.
// A card that is not yet invoiced will be billed by the new company, so show its name
// and GSTIN. Cards invoiced under ST/ keep the company that issued that invoice.
// Partner-billed cards are never touched. The address is unchanged.
const OLD_COMPANY_GSTIN = "29AMIPP3288M1Z6";

export function displayBillFrom(billFrom: any, salesInvoiceNumber?: string | null): any {
  const invoice = String(salesInvoiceNumber || "").trim();
  const isOldCompany = billFrom?.gstin === OLD_COMPANY_GSTIN;
  if (!isOldCompany || (invoice && !invoice.toUpperCase().startsWith("P91TFPL/"))) return billFrom;
  return {
    ...billFrom,
    name: "PLUSNINEONE TECH FILMS PRIVATE LIMITED",
    gstin: "29AARCP2619L1ZQ",
  };
}
