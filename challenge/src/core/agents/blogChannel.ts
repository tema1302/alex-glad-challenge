// Единый инвариант мультиблога: автопубликация не-дефолтного блога без
// собственного Telegram-канала запрещена. Иначе publishPost молча уходит в
// общий TG_CHAT_ID, и храмовый пост оказывается в чужом канале.
import { DEFAULT_BLOG_SLUG, type BlogRow } from '../db.js';

export function assertPublishableBlog(blog: BlogRow): void {
  if (blog.slug !== DEFAULT_BLOG_SLUG && !blog.tg_chat_id?.trim()) {
    throw new Error(
      `У блога «${blog.name}» не настроен Telegram-канал — публикация отменена, черновик сохранён`,
    );
  }
}
