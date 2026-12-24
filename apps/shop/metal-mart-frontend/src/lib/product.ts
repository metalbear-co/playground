/** Product from inventory API. image_urls preferred; image_url for legacy. */
export type Product = {
  id: number;
  name: string;
  description: string | null;
  price_cents: number;
  stock: number;
  image_url?: string | null;
  image_urls?: string[] | null;
  is_new?: boolean;
};

/** The API can return empty or non-string entries; an image element must not get one as its source. */
function isImageRef(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Primary image for thumbnails (first in array, or legacy image_url). */
export function getPrimaryImageUrl(product: Product): string | null {
  return getImageUrls(product)[0] ?? null;
}

/** All image URLs for product (front, back, etc.). */
export function getImageUrls(product: Product): string[] {
  const urls = Array.isArray(product.image_urls) ? product.image_urls.filter(isImageRef) : [];
  if (urls.length > 0) return urls;
  return isImageRef(product.image_url) ? [product.image_url] : [];
}
