<script setup lang="ts">
export type NavicatIconName = "connection" | "newQuery" | "tables" | "views" | "functions" | "users" | "sqlFiles" | "sqlLibrary" | "bookmarks" | "transfer" | "schemaDiff" | "dataCompare" | "backups" | "driverStore" | "pluginCenter" | "history" | "ai" | "more" | "snippet";

withDefaults(
  defineProps<{
    name: NavicatIconName;
    size?: number;
  }>(),
  {
    size: 26,
  },
);
</script>

<template>
  <!-- Connection: Navicat green database cylinder with plus badge -->
  <svg v-if="name === 'connection'" :width="size" :height="size" viewBox="0 0 28 28" fill="none" aria-hidden="true" class="navicat-duotone-icon shrink-0">
    <ellipse cx="12.5" cy="7" rx="8.5" ry="3.2" fill="#4DC97B" />
    <path d="M4 7v5.2c0 1.77 3.8 3.2 8.5 3.2s8.5-1.43 8.5-3.2V7c0 1.77-3.8 3.2-8.5 3.2S4 8.77 4 7Z" fill="#29A85B" />
    <path d="M4 12.2v5.3c0 1.77 3.8 3.2 8.5 3.2s8.5-1.43 8.5-3.2v-5.3c0 1.77-3.8 3.2-8.5 3.2S4 13.97 4 12.2Z" fill="#1F8E4C" />
    <path d="M4 17.5v3.3c0 1.77 3.8 3.2 8.5 3.2s8.5-1.43 8.5-3.2v-3.3c0 1.77-3.8 3.2-8.5 3.2S4 19.27 4 17.5Z" fill="#17763E" />
    <circle cx="21" cy="20.5" r="5.5" fill="#1B9E51" stroke="var(--navicat-ribbon-bg, #F3F5F8)" stroke-width="1.5" />
    <path d="M21 17.8v5.4M18.3 20.5h5.4" stroke="#FFFFFF" stroke-width="1.8" stroke-linecap="round" />
  </svg>

  <!-- New Query: Navicat blue/green query sheet with sparkle/plus -->
  <svg v-else-if="name === 'newQuery'" :width="size" :height="size" viewBox="0 0 28 28" fill="none" aria-hidden="true" class="navicat-duotone-icon shrink-0">
    <rect x="4" y="3.5" width="17" height="21" rx="2.5" fill="#E3F2FD" stroke="#2680EB" stroke-width="1.5" />
    <path d="M4 6a2.5 2.5 0 0 1 2.5-2.5h12A2.5 2.5 0 0 1 21 6v2.5H4V6Z" fill="#2680EB" />
    <rect x="7.5" y="11.5" width="9" height="1.8" rx="0.9" fill="#2680EB" />
    <rect x="7.5" y="15" width="6.5" height="1.8" rx="0.9" fill="#5BA4F5" />
    <rect x="7.5" y="18.5" width="8" height="1.8" rx="0.9" fill="#5BA4F5" />
    <circle cx="21" cy="20.5" r="5.5" fill="#1FA95B" stroke="var(--navicat-ribbon-bg, #F3F5F8)" stroke-width="1.5" />
    <path d="M19.5 18.2l4 2.3-4 2.3v-4.6Z" fill="#FFFFFF" />
  </svg>

  <!-- Tables: Navicat iconic sky-blue solid grid table -->
  <svg v-else-if="name === 'tables'" :width="size" :height="size" viewBox="0 0 28 28" fill="none" aria-hidden="true" class="navicat-duotone-icon shrink-0">
    <rect x="3.5" y="4.5" width="21" height="19" rx="2.5" fill="#D4EBFF" stroke="#1E88E5" stroke-width="1.4" />
    <path d="M3.5 7a2.5 2.5 0 0 1 2.5-2.5h16A2.5 2.5 0 0 1 24.5 7v3.2h-21V7Z" fill="#1E88E5" />
    <path d="M10.5 10.2v13.3M17.5 10.2v13.3M3.5 14.8h21M3.5 19.2h21" stroke="#64B5F6" stroke-width="1.3" />
  </svg>

  <!-- Views: Navicat cyan spectacles / view icon -->
  <svg v-else-if="name === 'views'" :width="size" :height="size" viewBox="0 0 28 28" fill="none" aria-hidden="true" class="navicat-duotone-icon shrink-0">
    <rect x="3.5" y="4.5" width="21" height="19" rx="2.5" fill="#D5F4FA" stroke="#0097B2" stroke-width="1.4" />
    <path d="M3.5 7a2.5 2.5 0 0 1 2.5-2.5h16A2.5 2.5 0 0 1 24.5 7v2.8h-21V7Z" fill="#0097B2" />
    <circle cx="10.2" cy="16.4" r="3" fill="#FFFFFF" stroke="#0097B2" stroke-width="1.6" />
    <circle cx="17.8" cy="16.4" r="3" fill="#FFFFFF" stroke="#0097B2" stroke-width="1.6" />
    <path d="M13.2 16.2h1.6" stroke="#0097B2" stroke-width="1.6" stroke-linecap="round" />
  </svg>

  <!-- Functions: Navicat blue f(x) -->
  <svg v-else-if="name === 'functions'" :width="size" :height="size" viewBox="0 0 28 28" fill="none" aria-hidden="true" class="navicat-duotone-icon shrink-0">
    <rect x="3.5" y="4.5" width="21" height="19" rx="3" fill="#E4EEFF" />
    <text x="14" y="18.5" text-anchor="middle" fill="#1565C0" font-family="Georgia, 'Times New Roman', serif" font-style="italic" font-weight="700" font-size="13.5">f(x)</text>
  </svg>

  <!-- Users: Navicat warm orange user icon -->
  <svg v-else-if="name === 'users'" :width="size" :height="size" viewBox="0 0 28 28" fill="none" aria-hidden="true" class="navicat-duotone-icon shrink-0">
    <circle cx="14" cy="9.5" r="4.5" fill="#FB8C00" />
    <path d="M5.5 22.8c0-4.2 3.8-7.3 8.5-7.3s8.5 3.1 8.5 7.3v.7h-17v-.7Z" fill="#F57C00" />
    <circle cx="14" cy="9.2" r="2.2" fill="#FFE0B2" fill-opacity="0.45" />
  </svg>

  <!-- SQL Files: Navicat teal/slate SQL folder sheet -->
  <svg v-else-if="name === 'sqlFiles'" :width="size" :height="size" viewBox="0 0 28 28" fill="none" aria-hidden="true" class="navicat-duotone-icon shrink-0">
    <path d="M3.5 7.5a2 2 0 0 1 2-2h5.2l2 2.2h9.8a2 2 0 0 1 2 2v11.8a2 2 0 0 1-2 2h-17a2 2 0 0 1-2-2v-14Z" fill="#FFCA52" stroke="#D98A00" stroke-width="1.3" />
    <rect x="7" y="12.5" width="14" height="7.5" rx="1.5" fill="#FFFFFF" fill-opacity="0.92" />
    <text x="14" y="18.2" text-anchor="middle" fill="#B56800" font-family="system-ui, sans-serif" font-weight="700" font-size="6.8">SQL</text>
  </svg>

  <!-- SQL Library / Queries: Navicat coral-orange query card -->
  <svg v-else-if="name === 'sqlLibrary'" :width="size" :height="size" viewBox="0 0 28 28" fill="none" aria-hidden="true" class="navicat-duotone-icon shrink-0">
    <rect x="4.5" y="4" width="19" height="20" rx="2.5" fill="#FFE7D9" stroke="#E66A2C" stroke-width="1.4" />
    <path d="M4.5 6.5A2.5 2.5 0 0 1 7 4h14a2.5 2.5 0 0 1 2.5 2.5V9h-19V6.5Z" fill="#E66A2C" />
    <rect x="8" y="12" width="12" height="2" rx="1" fill="#E66A2C" />
    <rect x="8" y="15.8" width="9" height="2" rx="1" fill="#F29563" />
    <rect x="8" y="19.5" width="10.5" height="2" rx="1" fill="#F29563" />
  </svg>

  <!-- Bookmarks: Navicat amber ribbon bookmark -->
  <svg v-else-if="name === 'bookmarks'" :width="size" :height="size" viewBox="0 0 28 28" fill="none" aria-hidden="true" class="navicat-duotone-icon shrink-0">
    <path d="M7 4.5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v19.5l-7-4.5-7 4.5V4.5Z" fill="#F59E0B" stroke="#C27803" stroke-width="1.3" />
    <path d="M14 7.5l1.3 2.6 2.9.4-2.1 2 .5 2.9-2.6-1.4-2.6 1.4.5-2.9-2.1-2 2.9-.4L14 7.5Z" fill="#FFFBEB" />
  </svg>

  <!-- Transfer: Navicat blue & orange sync/transfer cylinders -->
  <svg v-else-if="name === 'transfer'" :width="size" :height="size" viewBox="0 0 28 28" fill="none" aria-hidden="true" class="navicat-duotone-icon shrink-0">
    <rect x="3.5" y="6" width="9.5" height="12" rx="2" fill="#D6EBFF" stroke="#1976D2" stroke-width="1.4" />
    <rect x="15" y="10" width="9.5" height="12" rx="2" fill="#FFE6CC" stroke="#E65100" stroke-width="1.4" />
    <path d="M10.5 10.5h8.5m0 0-2.5-2.5m2.5 2.5-2.5 2.5" stroke="#1976D2" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
    <path d="M17.5 17.5H9m0 0 2.5-2.5M9 17.5l2.5 2.5" stroke="#E65100" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
  </svg>

  <!-- Schema Diff: Navicat indigo structure compare -->
  <svg v-else-if="name === 'schemaDiff'" :width="size" :height="size" viewBox="0 0 28 28" fill="none" aria-hidden="true" class="navicat-duotone-icon shrink-0">
    <rect x="3.5" y="5" width="9" height="18" rx="2" fill="#E3E8FF" stroke="#4F46E5" stroke-width="1.4" />
    <rect x="15.5" y="5" width="9" height="18" rx="2" fill="#DCFCE7" stroke="#16A34A" stroke-width="1.4" />
    <path d="M6 10h4M6 14h4M6 18h4" stroke="#4F46E5" stroke-width="1.6" stroke-linecap="round" />
    <path d="M18 10h4M18 14h4M18 18h4" stroke="#16A34A" stroke-width="1.6" stroke-linecap="round" />
    <path d="M12.5 14h3" stroke="#64748B" stroke-width="1.8" stroke-linecap="round" />
  </svg>

  <!-- Data Compare: Navicat teal/blue rows sync -->
  <svg v-else-if="name === 'dataCompare'" :width="size" :height="size" viewBox="0 0 28 28" fill="none" aria-hidden="true" class="navicat-duotone-icon shrink-0">
    <rect x="3.5" y="5" width="21" height="8" rx="2" fill="#D4EBFF" stroke="#0284C7" stroke-width="1.3" />
    <rect x="3.5" y="15" width="21" height="8" rx="2" fill="#CCFBF1" stroke="#0D9488" stroke-width="1.3" />
    <path d="M7 9h6M17 9h4M7 19h4M15 19h6" stroke="#0369A1" stroke-width="1.6" stroke-linecap="round" />
  </svg>

  <!-- Backups: Navicat slate-blue backup vault -->
  <svg v-else-if="name === 'backups'" :width="size" :height="size" viewBox="0 0 28 28" fill="none" aria-hidden="true" class="navicat-duotone-icon shrink-0">
    <rect x="4" y="4.5" width="20" height="19" rx="3" fill="#64748B" />
    <rect x="7" y="7.5" width="14" height="13" rx="2" fill="#94A3B8" />
    <circle cx="14" cy="14" r="4.2" fill="#FFFFFF" />
    <path d="M14 11.4V14l2 1.4" stroke="#334155" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
  </svg>

  <!-- Driver Store: Navicat amber cube package -->
  <svg v-else-if="name === 'driverStore'" :width="size" :height="size" viewBox="0 0 28 28" fill="none" aria-hidden="true" class="navicat-duotone-icon shrink-0">
    <path d="M14 4L23 8.8v10.4L14 24l-9-4.8V8.8L14 4Z" fill="#FDE68A" stroke="#D97706" stroke-width="1.4" stroke-linejoin="round" />
    <path d="M14 4l9 4.8-9 4.7-9-4.7L14 4Z" fill="#F59E0B" />
    <path d="M14 13.5V24" stroke="#D97706" stroke-width="1.4" />
  </svg>

  <!-- Plugin Center: Navicat violet plug/module -->
  <svg v-else-if="name === 'pluginCenter'" :width="size" :height="size" viewBox="0 0 28 28" fill="none" aria-hidden="true" class="navicat-duotone-icon shrink-0">
    <rect x="5" y="10" width="18" height="12" rx="3" fill="#EDE9FE" stroke="#7C3AED" stroke-width="1.4" />
    <path d="M10 5v5M18 5v5" stroke="#7C3AED" stroke-width="2" stroke-linecap="round" />
    <circle cx="14" cy="16" r="2.8" fill="#8B5CF6" />
  </svg>

  <!-- History: Navicat cobalt clock -->
  <svg v-else-if="name === 'history'" :width="size" :height="size" viewBox="0 0 28 28" fill="none" aria-hidden="true" class="navicat-duotone-icon shrink-0">
    <circle cx="14" cy="14" r="9.5" fill="#E0F2FE" stroke="#0284C7" stroke-width="1.6" />
    <path d="M14 9v5.2l3.6 2.2" stroke="#0369A1" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" />
  </svg>

  <!-- AI Assistant: Navicat 17 Automation/AI bot -->
  <svg v-else-if="name === 'ai'" :width="size" :height="size" viewBox="0 0 28 28" fill="none" aria-hidden="true" class="navicat-duotone-icon shrink-0">
    <path d="M14 4.5v3" stroke="#0D9488" stroke-width="1.8" stroke-linecap="round" />
    <circle cx="14" cy="4.2" r="1.5" fill="#14B8A6" />
    <rect x="5" y="8" width="18" height="14.5" rx="4" fill="#CCFBF1" stroke="#0D9488" stroke-width="1.5" />
    <circle cx="10.5" cy="14.5" r="1.8" fill="#0F766E" />
    <circle cx="17.5" cy="14.5" r="1.8" fill="#0F766E" />
    <path d="M10.5 18.8h7" stroke="#0F766E" stroke-width="1.6" stroke-linecap="round" />
  </svg>

  <!-- Snippet badge: Navicat green code braces icon -->
  <svg v-else-if="name === 'snippet'" :width="size" :height="size" viewBox="0 0 24 24" fill="none" aria-hidden="true" class="navicat-duotone-icon shrink-0">
    <rect x="2" y="2" width="20" height="20" rx="4" fill="#DCFCE7" stroke="#22C55E" stroke-width="1.2" />
    <path d="M9.5 7.5C8 7.5 7.5 8.5 7.5 9.8v.8c0 .8-.5 1.4-1.3 1.4.8 0 1.3.6 1.3 1.4v.8c0 1.3.5 2.3 2 2.3M14.5 7.5c1.5 0 2 1 2 2.3v.8c0 .8.5 1.4 1.3 1.4-.8 0-1.3.6-1.3 1.4v.8c0 1.3-.5 2.3-2 2.3" stroke="#15803D" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
  </svg>

  <!-- More dots -->
  <svg v-else :width="size" :height="size" viewBox="0 0 28 28" fill="none" aria-hidden="true" class="navicat-duotone-icon shrink-0">
    <circle cx="8" cy="14" r="2.2" fill="#475569" />
    <circle cx="14" cy="14" r="2.2" fill="#475569" />
    <circle cx="20" cy="14" r="2.2" fill="#475569" />
  </svg>
</template>
