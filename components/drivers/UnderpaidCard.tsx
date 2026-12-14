import { TrendingDown } from 'lucide-react';
import { UNDERPAID_BELOW_PERCENT, formatCurrency, formatDate, type TwoMonthPay } from '../../utils';

export interface UnderpaidDriver {
  id: string;
  name: string;
  carPlate: string;
  pay: TwoMonthPay;
}

/**
 * Drivers paying below the contract rent: money received over the last 2 months under UNDERPAID_BELOW_PERCENT of the
 * rent that fell due, whatever their old balance (see twoMonthPay). Shown only when there is at least one.
 */
export default function UnderpaidCard({ drivers, onShowDriver }: { drivers: UnderpaidDriver[]; onShowDriver: (driverId: string) => void }) {
  if (drivers.length === 0) return null;
  const { from, to } = drivers[0].pay;
  return (
    <section aria-labelledby="underpaid-heading" className="bg-white rounded-2xl border border-rose-200 shadow-md p-4 print:hidden">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 mb-2 pb-2 border-b border-gray-200">
        <h2 id="underpaid-heading" className="flex items-center gap-2 text-sm font-bold text-gray-900">
          <TrendingDown className="w-4 h-4 text-rose-600 shrink-0" aria-hidden="true" />
          Underpaying (2 months)
          <span className="whitespace-nowrap bg-rose-50 text-rose-700 text-xs font-black px-2 py-0.5 rounded-full uppercase border border-rose-200 tracking-wider">{drivers.length} drivers</span>
        </h2>
        <p className="text-xs text-gray-600">Paid under {UNDERPAID_BELOW_PERCENT}% of rent due, {formatDate(from)} to {formatDate(to)}</p>
      </div>
      <ul className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-1.5">
        {drivers.map(({ id, name, carPlate, pay }) => (
          <li key={id}>
            <button
              type="button"
              onClick={() => onShowDriver(id)}
              aria-label={`${name}, ${carPlate}: paid ${formatCurrency(pay.paid)} of ${formatCurrency(pay.due)} due, ${pay.percent}%. Show in the list`}
              className="group w-full text-left flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg border border-gray-100 bg-gray-50/55 hover:bg-rose-50/60 hover:border-rose-200 transition-colors text-xs"
            >
              <span className="min-w-0 leading-tight">
                <span title={name} className="block truncate font-bold text-gray-800">{name}</span>
                <span className="block font-mono text-gray-500">{carPlate}</span>
              </span>
              <span className="shrink-0 flex flex-col items-end gap-0.5">
                <span className="px-2 py-1 rounded-lg leading-none bg-rose-100/90 text-rose-950 font-mono font-extrabold">{pay.percent}%</span>
                <span className="font-mono font-semibold text-gray-700 whitespace-nowrap">{formatCurrency(pay.paid)} / {formatCurrency(pay.due)}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
