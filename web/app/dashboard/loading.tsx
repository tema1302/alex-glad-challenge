// Route-level skeleton: переход в раздел отвечает сразу, без «зависшего» экрана.
import { Skeleton } from '../components/ui/Skeleton';

export default function Loading() {
  return (
    <div className="space-y-4" aria-busy="true" aria-label="Загрузка дашборда">
      <Skeleton variant="line" className="h-7 w-56" />
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Skeleton className="h-24" />
        <Skeleton className="h-24" />
        <Skeleton className="h-24" />
        <Skeleton className="h-24" />
      </div>
      <Skeleton className="h-56" />
    </div>
  );
}
