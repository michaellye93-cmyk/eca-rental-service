
// A const object rather than an enum so Node's built-in TypeScript support can load it in tests.
export const DriverStatus = {
  GOOD: 'GOOD',
  MID: 'MID',
  BAD: 'BAD'
} as const;
export type DriverStatus = typeof DriverStatus[keyof typeof DriverStatus];

/** How firmly collection messages are worded for a driver. */
export type CollectionTone = 'SOFT' | 'POLITE' | 'FIRM';

export interface PaymentTransaction {
  id: string;
  date: string; // YYYY-MM-DD
  amount: number;
  serviceClaim?: number;
  paymentMethod?: 'BANK TRANSFER' | 'CASH DEPOSIT' | 'CASH' | 'DEPOSIT CONTRA' | 'CLAIM';
  /** The receipt or DuitNow reference, when one was typed. */
  reference?: string;
  /** The payment_accounts id of the account the money went into; absent for untagged payments. */
  receivedInto?: string;
}

export interface Driver {
  id: string;
  nric: string; // Acts as password
  email?: string;
  /** Mobile or phone number stored as 60 followed by the number (no spaces), for WhatsApp. */
  phone?: string;
  /** The exact name of the driver's WhatsApp group, e.g. "ALI XAA1001 TUE". */
  whatsappGroup?: string;
  name: string;
  address?: string;
  /** How collections are made with this driver (typed only in Add / Edit Driver; never shown to the driver). An empty
   * text means "being cleared" when saving. */
  collectionArrangement?: string; // e.g. "Monthly RM1,000 by the 5th"
  collectionTone?: CollectionTone | '';
  collectionLanguage?: string; // BM, EN, ZH or MIXED
  contactWindow?: string; // e.g. "weekday mornings"
  collectionNote?: string;
  /** Who to call when the driver can't be reached, and their phone; printed on the agreement. */
  emergencyContactName?: string;
  emergencyContactPhone?: string;
  /** Who services and maintains the car: the Company (service claims allowed) or the Lessee (no service claims). Typed
   * only in Add / Edit Driver; the agreement reads it. An empty text means "being cleared" when saving. */
  serviceBy?: 'LESSOR' | 'LESSEE' | '';
  carPlate: string;
  contractStartDate: string; // YYYY-MM-DD
  contractEndDate?: string; // YYYY-MM-DD (New)
  
  category?: 'SEWABELI' | 'SEWA_BIASA'; // New Category

  // Generalized Duration and Rate
  rentalCycle: 'WEEKLY' | 'MONTHLY'; 
  contractDuration: number; // Number of Cycles (Weeks or Months)
  rentalRate: number; // Amount per Cycle
  
  totalAmountPaid: number;
  paymentHistory: PaymentTransaction[];
  isDelisted?: boolean;
  delistDate?: string; // YYYY-MM-DD
  tags?: string[];

  // New Performance Metrics from SQL View
  avgDaysLate?: number;
  lastDaysLate?: number;
  performanceVelocity?: number;
}

export interface DriverMetrics {
  cyclesElapsed: number;
  expectedPayment: number;
  
  // New separated financial fields
  principalOutstanding: number; // The Base Debt (Pure Rent)
  penaltyAmount: number;        // The Accrued Penalty (Projection)
  totalOutstanding: number;     // Base Only (Principal) to ensure Admin View doesn't include projection
  
  cyclesOwed: number;
  status: DriverStatus;
  progressPercent: number;
  dailyInterest: number;        // Next day's penalty increment
}

/** A driver with the balance figures the admin screens derive from the shared rent schedule. */
export interface DriverWithMetrics extends Driver {
  metrics: DriverMetrics;
  activeBalance: { baseValue: number; accruedInterest: number };
}

export interface Invoice {
  id: string;             // driverId_cycleIndex
  driverId: string;
  cycleIndex: number;
  dueDate: string;        // YYYY-MM-DD
  amount: number;
  amountPaid: number;
  remainingBalance: number;
  status: 'PAID' | 'PARTIAL' | 'UNPAID' | 'CANCELLED' | 'FUTURE';
}
