// Synthetic statement fixtures in each provider's export layout. No real data.

export const LLOYDS_CSV = `Transaction Date,Transaction Type,Sort Code,Account Number,Transaction Description,Debit Amount,Credit Amount,Balance
10/04/2026,DEB,'30-00-00,12345678,TESCO STORES 2041,42.10,,2135.40
08/04/2026,FPI,'30-00-00,12345678,OMS DIGITAL LTD SALARY,,2500.00,2177.50
07/04/2026,DD,'30-00-00,12345678,AMERICAN EXPRESS,320.00,,-322.50
06/04/2026,DEB,'30-00-00,12345678,PRET A MANGER,3.50,,-2.50
`;

export const AMEX_CSV = `Date,Description,Amount
02/04/2026,NETFLIX.COM,15.99
08/04/2026,PAYMENT RECEIVED - THANK YOU,-320.00
09/04/2026,DISHOOM MANCHESTER,45.00
12/04/2026,NETFLIX.COM REFUND,-15.99
`;

export const MONZO_CSV = `Transaction ID,Date,Time,Type,Name,Emoji,Category,Amount,Currency,Local amount,Local currency,Notes and #tags,Address,Receipt,Description,Category split,Money Out,Money In
tx_0001,06/04/2026,09:12:00,Card payment,Pret A Manger,,Eating out,-4.20,GBP,-4.20,GBP,,,,PRET A MANGER,,-4.20,
tx_0002,07/04/2026,10:00:00,Pot transfer,Savings,,Savings,-100.00,GBP,-100.00,GBP,,,,Savings pot,,-100.00,
tx_0003,08/04/2026,14:30:00,Card payment,Boulangerie Paris,,Eating out,-8.60,GBP,-10.00,EUR,,,,BOULANGERIE,,-8.60,
tx_0004,09/04/2026,08:00:00,Faster payment,Lloyds,,Transfers,200.00,GBP,200.00,GBP,,,,FROM LLOYDS,,,200.00
`;
