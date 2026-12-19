"use client"

import { useEffect, useMemo, useState } from "react"
import { Minus, Plus } from "lucide-react"
import { toast } from "sonner"
import { api } from "@/lib/api"
import { useCartStore } from "@/store/cart"
import { getProductImageUrl } from "@/lib/product-utils"
import { LoadingWithLogo } from "@/components/loading-with-logo"

/* ───────────────────────── types & helpers ───────────────────────── */

interface OptionValue {
  option_value_id: number
  option_value: string
  product_option_id: number
  product_option_price?: number | string
  product_option_price_prefix?: string
}

interface ProductOptionGroup {
  option_id: number
  option_name: string
  option_type?: string
  required?: boolean
  values: OptionValue[]
}

interface SinglePageProduct {
  product_id: number
  product_name: string
  product_description?: string
  short_description?: string
  product_price: string
  has_discount?: boolean
  discounted_price?: number
  min_quantity?: number | null
  options?: ProductOptionGroup[]
  [key: string]: any
}

type OptionKind = "radio" | "checkbox" | "dropdown" | "text"

const optionKind = (o: ProductOptionGroup): OptionKind => {
  const t = (o.option_type || "").toLowerCase().trim()
  if (t === "checkbox" || t === "check" || t === "check_button") return "checkbox"
  if (t === "dropdown" || t === "select" || t === "select_box") return "dropdown"
  if (t === "text" || t === "textarea" || t === "input") return "text"
  return "radio"
}

const signedPrice = (v: OptionValue) => {
  const p = parseFloat(String(v.product_option_price ?? 0)) || 0
  return v.product_option_price_prefix === "-" ? -p : p
}

const money = (n: number) => `$${n.toFixed(2)}`

// "+$20.00" suffix, omitted for free values or when the label already shows the price
const priceSuffix = (v: OptionValue) => {
  const p = signedPrice(v)
  if (p === 0) return ""
  const abs = money(Math.abs(p))
  if (v.option_value?.includes(abs)) return ""
  return ` (${p > 0 ? "+" : "-"}${abs})`
}

const basePrice = (p: SinglePageProduct) =>
  parseFloat(String(p.has_discount && p.discounted_price ? p.discounted_price : p.product_price)) || 0

const minQtyOf = (p: SinglePageProduct) =>
  p.min_quantity ? Math.max(1, parseInt(String(p.min_quantity))) : 1

/* ───────────────────────── quantity stepper ───────────────────────── */

// −/+ buttons with a typeable number, so large quantities don't need dozens of clicks.
// While typing the box may be empty; the value is clamped to `min` when it loses focus.
function QtyStepper({
  value,
  min,
  onChange,
  label,
  small,
}: {
  value: number
  min: number
  onChange: (n: number) => void
  label: string
  small?: boolean
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const btn = small ? "px-2 py-1" : "px-2.5 py-1.5"
  const icon = small ? "h-3 w-3" : "h-3.5 w-3.5"
  return (
    <div className="flex items-center rounded-md border border-gray-200 overflow-hidden flex-shrink-0">
      <button
        type="button"
        aria-label={`Decrease ${label}`}
        disabled={value <= min}
        onClick={() => {
          setDraft(null)
          onChange(Math.max(min, value - 1))
        }}
        className={`${btn} text-gray-600 hover:bg-gray-50 disabled:opacity-40`}
      >
        <Minus className={icon} />
      </button>
      <input
        type="text"
        inputMode="numeric"
        aria-label={label}
        // Show what is being typed only while it still matches the real value (an external reset wins)
        value={draft !== null && (draft === "" || parseInt(draft, 10) === value) ? draft : String(value)}
        onChange={(e) => {
          const digits = e.target.value.replace(/\D/g, "").slice(0, 4)
          setDraft(digits)
          if (digits !== "") onChange(parseInt(digits, 10))
        }}
        onBlur={() => {
          const emptied = draft === ""
          setDraft(null)
          onChange(emptied ? min : Math.max(min, value))
        }}
        className={`${small ? "w-9 text-[11px]" : "w-11 text-[12px]"} text-center font-medium text-gray-900 focus:outline-none`}
      />
      <button
        type="button"
        aria-label={`Increase ${label}`}
        onClick={() => {
          setDraft(null)
          onChange(value + 1)
        }}
        className={`${btn} text-gray-600 hover:bg-gray-50`}
      >
        <Plus className={icon} />
      </button>
    </div>
  )
}

/* ───────────────────────── product row ───────────────────────── */

function ProductRow({ product }: { product: SinglePageProduct }) {
  const addItem = useCartStore((s) => s.addItem)
  const options = useMemo(
    () => (product.options || []).filter((o) => Array.isArray(o.values) && o.values.length > 0 && optionKind(o) !== "text"),
    [product.options],
  )
  const choiceOptions = options.filter((o) => optionKind(o) !== "checkbox") // radio + dropdown: apply to the whole order
  const addOnOptions = options.filter((o) => optionKind(o) === "checkbox") // each value gets its own quantity

  const minQty = minQtyOf(product)
  const hasAddOns = addOnOptions.length > 0
  const [selected, setSelected] = useState<Record<number, number>>(() => {
    // Pre-select the first value of required single-choice options
    const init: Record<number, number> = {}
    for (const o of choiceOptions) if (o.required) init[o.option_id] = o.values[0].option_value_id
    return init
  })
  // Product-level quantity, used only when the product has no add-on options
  const [plainQty, setPlainQty] = useState(minQty)
  // Quantity per add-on value, keyed "optionId:valueId". With add-ons the total quantity is the sum of these.
  const [alloc, setAlloc] = useState<Record<string, number>>({})
  const [comments, setComments] = useState("")

  const keyOf = (o: ProductOptionGroup, v: OptionValue) => `${o.option_id}:${v.option_value_id}`
  const findValue = (o: ProductOptionGroup, id: number) => o.values.find((v) => v.option_value_id === id)
  const allocatedTotal = Object.values(alloc).reduce((a, b) => a + b, 0)
  const totalQty = hasAddOns ? allocatedTotal : plainQty

  const setAllocQty = (key: string, n: number) =>
    setAlloc((prev) => ({ ...prev, [key]: Math.max(0, Math.floor(n) || 0) }))

  // With add-ons the minimum applies to each option on its own: a value is either skipped (0) or ordered at >= minQty
  const belowMin = (n: number) => n > 0 && n < minQty

  // Price of one unit before any add-on: base + the shared single-choice selections
  const choiceUnitPrice = useMemo(() => {
    let total = basePrice(product)
    for (const o of choiceOptions) {
      const v = selected[o.option_id] ? findValue(o, selected[o.option_id]) : undefined
      if (v) total += signedPrice(v)
    }
    return total
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [product, selected])

  const totalPrice = useMemo(() => {
    if (!hasAddOns) return choiceUnitPrice * plainQty
    let total = 0
    for (const o of addOnOptions) {
      for (const v of o.values) total += (alloc[keyOf(o, v)] || 0) * (choiceUnitPrice + signedPrice(v))
    }
    return total
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [choiceUnitPrice, plainQty, alloc, hasAddOns])

  // "From" price = base + cheapest value of each required single-choice option
  const fromPrice = useMemo(() => {
    let total = basePrice(product)
    for (const o of choiceOptions) {
      if (o.required) total += Math.min(...o.values.map(signedPrice))
    }
    return total
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [product])

  const handleAdd = () => {
    for (const o of choiceOptions) {
      if (o.required && !selected[o.option_id]) {
        toast.error(`Please select ${o.option_name}`)
        return
      }
    }
    if (totalQty < 1) {
      toast.error(hasAddOns ? "Please choose a quantity for at least one option" : "Please choose a quantity")
      return
    }
    if (hasAddOns) {
      if (Object.values(alloc).some(belowMin)) {
        toast.error(`Minimum order quantity is ${minQty}`)
        return
      }
    } else if (plainQty < minQty) {
      toast.error(`Minimum order quantity is ${minQty}`)
      return
    }
    for (const o of addOnOptions) {
      if (o.required && !o.values.some((v) => (alloc[keyOf(o, v)] || 0) > 0)) {
        toast.error(`Please select at least one ${o.option_name}`)
        return
      }
    }

    const toCartOption = (o: ProductOptionGroup, v: OptionValue) => ({
      option_id: o.option_id,
      option_name: o.option_name,
      option_value_id: v.option_value_id,
      option_value: v.option_value,
      product_option_id: v.product_option_id,
      option_price: v.product_option_price,
      option_price_prefix: v.product_option_price_prefix,
    })
    const sharedOptions: any[] = []
    for (const o of choiceOptions) {
      const v = selected[o.option_id] ? findValue(o, selected[o.option_id]) : undefined
      if (v) sharedOptions.push(toCartOption(o, v))
    }

    // One cart line per add-on value that has a quantity (or a single line for products without add-ons)
    const lines: { qty: number; opts: any[] }[] = []
    if (hasAddOns) {
      for (const o of addOnOptions) {
        for (const v of o.values) {
          const qty = alloc[keyOf(o, v)] || 0
          if (qty > 0) lines.push({ qty, opts: [...sharedOptions, toCartOption(o, v)] })
        }
      }
    } else {
      lines.push({ qty: plainQty, opts: sharedOptions })
    }

    lines.forEach(({ qty, opts }) => {
      addItem({
        product_id: product.product_id,
        product_name: product.product_name,
        product_price: String(basePrice(product)),
        product_image: getProductImageUrl(product as any),
        quantity: qty,
        // Every line meets the minimum on its own, so the cart can keep enforcing it per line
        min_quantity: minQty > 1 ? minQty : undefined,
        options: opts.length > 0 ? opts : undefined,
        item_comments: comments.trim() || undefined,
      })
    })
    toast.success(`${product.product_name} added to cart`)
    setPlainQty(minQty)
    setAlloc({})
    setComments("")
  }

  const image = getProductImageUrl(product as any)
  const description = product.short_description || product.product_description

  return (
    <div className="flex flex-col md:flex-row bg-white rounded-lg border border-gray-200 shadow-sm overflow-hidden">
      {/* Image */}
      <div className="md:w-[172px] md:flex-shrink-0 h-44 md:h-auto bg-gray-50">
        {image ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={image} alt={product.product_name} className="w-full h-full object-cover" />
        ) : null}
      </div>

      {/* Name / price / description */}
      <div className="p-4 md:w-[240px] md:flex-shrink-0">
        <h3 className="font-semibold text-gray-900 text-[15px] leading-snug flex items-start gap-2">
          <span>{product.product_name}</span>
        </h3>
        {fromPrice > 0 && (
          <p className="mt-1.5 text-[13px] font-semibold text-gray-900">
            {options.some((o) => o.required) || choiceOptions.some((o) => o.values.length > 1) ? "From " : ""}
            {money(fromPrice)}
          </p>
        )}
        {description && <p className="mt-3 text-[11px] leading-relaxed text-gray-500 line-clamp-4">{description}</p>}
      </div>

      {/* Options + add to cart */}
      <div className="flex-1 p-4 md:pl-2 flex flex-col gap-3 min-w-0">
        {choiceOptions.length > 0 && (
          <div className="flex flex-wrap gap-x-6 gap-y-3 md:justify-between">
            {choiceOptions.map((o) => {
              const kind = optionKind(o)
              return (
                <div key={o.option_id} className={kind === "dropdown" ? "md:ml-auto" : ""}>
                  <div className="text-[11px] font-semibold text-gray-800 mb-1.5">
                    {o.option_name}
                    {kind === "radio" || o.required ? " (Select One)" : ""}:
                  </div>
                  {kind === "radio" ? (
                    <div className="flex flex-wrap gap-2">
                      {o.values.map((v) => {
                        const on = selected[o.option_id] === v.option_value_id
                        return (
                          <button
                            key={v.option_value_id}
                            type="button"
                            onClick={() =>
                              setSelected((prev) => ({
                                ...prev,
                                // allow un-selecting an optional radio
                                [o.option_id]: on && !o.required ? 0 : v.option_value_id,
                              }))
                            }
                            className={`flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11px] transition-colors ${
                              on
                                ? "border-[#E03A3E] bg-[#FFF1F1] text-gray-900"
                                : "border-gray-200 bg-white text-gray-600 hover:border-[#E03A3E]"
                            }`}
                          >
                            <span
                              className={`w-3 h-3 rounded-full border flex items-center justify-center ${
                                on ? "border-[#E03A3E]" : "border-gray-300"
                              }`}
                            >
                              {on && <span className="w-1.5 h-1.5 rounded-full bg-[#E03A3E]" />}
                            </span>
                            {v.option_value}
                            {priceSuffix(v).replace(/[()]/g, "")}
                          </button>
                        )
                      })}
                    </div>
                  ) : (
                    <select
                      value={selected[o.option_id] || ""}
                      onChange={(e) =>
                        setSelected((prev) => ({ ...prev, [o.option_id]: e.target.value ? Number(e.target.value) : 0 }))
                      }
                      className="min-w-[180px] max-w-full rounded-md border border-gray-200 bg-white px-2.5 py-1.5 text-[11px] text-gray-800 focus:outline-none focus:border-[#E03A3E]"
                    >
                      {!o.required && <option value="">Select {o.option_name}</option>}
                      {o.values.map((v) => (
                        <option key={v.option_value_id} value={v.option_value_id}>
                          {v.option_value}
                          {priceSuffix(v)}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              )
            })}
          </div>
        )}

        {addOnOptions.map((o) => (
          <div key={o.option_id}>
            <div className="text-[11px] font-semibold text-gray-800 mb-1.5">
              {o.option_name}
              {o.required ? " (Required)" : ""}:
            </div>
            <div className="flex flex-col gap-1.5">
              {o.values.map((v) => {
                const key = keyOf(o, v)
                const n = alloc[key] || 0
                const short = belowMin(n)
                return (
                  <div key={v.option_value_id} className="flex flex-col gap-0.5">
                    <div className="flex items-center justify-between gap-3 text-[11px] text-gray-600">
                      <span className={n > 0 ? "text-gray-900 font-medium" : ""}>
                        {v.option_value}
                        {priceSuffix(v)}
                      </span>
                      <QtyStepper
                        small
                        value={n}
                        min={0}
                        label={`${o.option_name} ${v.option_value} quantity`}
                        onChange={(q) => setAllocQty(key, q)}
                      />
                    </div>
                    {short && (
                      <p className="text-[10px] text-red-600 text-right">
                        Minimum order quantity is {minQty}
                      </p>
                    )}
                  </div>
                )
              })}
            </div>
          </div>
        ))}
        {hasAddOns && (
          <p className="text-[10px] text-gray-500">
            {allocatedTotal} item{allocatedTotal !== 1 ? "s" : ""} selected
            {minQty > 1 ? ` · minimum order quantity is ${minQty} per option` : ""}
          </p>
        )}

        <div>
          <label className="text-[11px] font-semibold text-gray-800 mb-1 block">Special Instructions or Comments</label>
          <textarea
            value={comments}
            onChange={(e) => setComments(e.target.value)}
            rows={2}
            placeholder="Enter any specific requests for this item..."
            className="w-full resize-none rounded-md border border-gray-200 bg-white px-2.5 py-1.5 text-[11px] text-gray-800 placeholder:text-gray-400 focus:outline-none focus:border-[#E03A3E]"
          />
        </div>

        {/* Qty + Add to cart */}
        <div className="mt-auto flex items-center justify-end gap-3 pt-1">
          {!hasAddOns && <QtyStepper value={plainQty} min={minQty} label="quantity" onChange={setPlainQty} />}
          <button
            type="button"
            onClick={handleAdd}
            disabled={totalQty < 1}
            className="rounded-md bg-[#E03A3E] disabled:opacity-50 disabled:cursor-not-allowed px-5 py-2 text-[12px] font-semibold text-white hover:bg-[#cc3236] transition-colors shadow-sm"
          >
            Add to Cart • {money(totalPrice)}
          </button>
        </div>
      </div>
    </div>
  )
}

/* ───────────────────────── category view ───────────────────────── */

export function SinglePageCategory({ categoryId }: { categoryId: number }) {
  const [products, setProducts] = useState<SinglePageProduct[]>([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let active = true
    setLoading(true)
    api
      .get(`/store/products/category/${categoryId}/with-options`)
      .then((res) => {
        if (active) setProducts(res.data.products || [])
      })
      .catch((err) => {
        console.error("Failed to load single page category", err)
        if (active) setProducts([])
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [categoryId])

  if (loading) return <LoadingWithLogo message="Loading products..." size="lg" />

  const visible = products.filter((p) => p.show_in_storefront !== false && p.show_in_storefront !== 0)
  if (visible.length === 0) return <div className="text-center py-12 text-gray-500">No products found</div>

  return (
    <div className="flex flex-col gap-4">
      {visible.map((p) => (
        <ProductRow key={p.product_id} product={p} />
      ))}
    </div>
  )
}
