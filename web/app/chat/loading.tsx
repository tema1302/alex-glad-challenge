// Route-level skeleton: переход в раздел отвечает сразу, без «зависшего» экрана.
import { Skeleton } from '../components/ui/Skeleton';

export default function Loading() {
  return (
    <div className="space-y-4" aria-busy="true" aria-label="Загрузка раздела">
      <Skeleton variant="line" className="h-6 w-40" />
      <Skeleton className="h-40" />
      <Skeleton className="h-28" />
    </div>
  );
}
