<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { useReplayToolboxStore } from '@/stores/replay-toolbox'
import { useToast } from '@/utils/toast'
import { apiGet, ApiError } from '@/utils/api'
import type { ReplaySettings, UploadTemplate } from '@/types/api'

const route = useRoute()
const store = useReplayToolboxStore()
const toast = useToast()

const principalId = computed(() => route.params.principalId as string)

const settingsDraft = ref<ReplaySettings>({
  principal_name: '',
  upload_template_id: '',
  auto_upload: 'false',
  auto_trigger: 'false',
  auto_trigger_schedule: '',
  max_count_per_run: '1',
})
const templates = ref<UploadTemplate[]>([])

onMounted(async () => {
  store.selectedPrincipalId = principalId.value
  await store.fetchSettings()
  await fetchTemplates()
})

watch(principalId, async (id) => {
  store.selectedPrincipalId = id
  await store.fetchSettings()
})

watch(
  () => store.settings,
  (settings) => {
    if (settings) settingsDraft.value = { ...settings }
  },
  { immediate: true },
)

async function fetchTemplates() {
  try {
    const res = await apiGet<UploadTemplate[]>('/api/upload_templates')
    templates.value = res.data || []
  } catch (err) {
    toast.error('加载模板失败: ' + (err instanceof ApiError ? err.message : String(err)))
  }
}

async function handleSave() {
  await store.updateSettings(settingsDraft.value)
}
</script>

<template>
  <div class="max-w-lg">
    <div class="bg-white rounded-xl border border-gray-200 p-5 shadow-sm">
      <h2 class="text-sm font-semibold text-gray-900 mb-4">主播回放配置</h2>
      <div class="space-y-4">
        <label class="block">
          <span class="text-xs text-gray-500">主播名称</span>
          <input
            v-model.trim="settingsDraft.principal_name"
            type="text"
            class="mt-1 w-full px-3 py-1.5 text-sm border border-gray-300 rounded-lg focus:ring-2 focus:ring-brand-500 focus:border-brand-500 outline-none"
          />
        </label>
        <label class="block">
          <span class="text-xs text-gray-500">投稿模板</span>
          <select
            v-model="settingsDraft.upload_template_id"
            class="mt-1 w-full px-3 py-1.5 text-sm border border-gray-300 rounded-lg focus:ring-2 focus:ring-brand-500 focus:border-brand-500 outline-none"
          >
            <option value="" disabled>选择模板投稿</option>
            <option v-for="t in templates" :key="t.id" :value="String(t.id)">
              {{ t.name }}
            </option>
          </select>
        </label>
        <label class="block">
          <span class="text-xs text-gray-500">单次最大处理数</span>
          <input
            v-model="settingsDraft.max_count_per_run"
            type="number"
            min="1"
            class="mt-1 w-full px-3 py-1.5 text-sm border border-gray-300 rounded-lg focus:ring-2 focus:ring-brand-500 focus:border-brand-500 outline-none"
          />
        </label>
        <div class="flex items-start justify-between gap-3 text-sm text-gray-700">
          <div>
            <span>自动投稿</span>
            <p class="mt-0.5 text-xs text-gray-400">回放处理完成后自动按所选模板投稿</p>
          </div>
          <button
            type="button"
            role="switch"
            :aria-checked="settingsDraft.auto_upload === 'true'"
            aria-label="自动投稿"
            class="relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors duration-200"
            :class="
              settingsDraft.auto_upload === 'true'
                ? 'bg-brand-600 shadow-[0_0_14px_-2px_var(--color-brand-500)]'
                : 'bg-gray-300'
            "
            @click="
              settingsDraft.auto_upload = settingsDraft.auto_upload === 'true' ? 'false' : 'true'
            "
          >
            <span
              class="inline-block h-5 w-5 transform rounded-full bg-[#ffffff] shadow-sm transition-transform duration-200"
              :class="
                settingsDraft.auto_upload === 'true' ? 'translate-x-[22px]' : 'translate-x-0.5'
              "
            />
          </button>
        </div>
        <div class="flex items-start justify-between gap-3 text-sm text-gray-700">
          <div>
            <span>下播自动拉取回放</span>
            <p class="mt-0.5 text-xs text-gray-400">
              该主播下播后自动同步快手回放并加入处理流水线，无需手动点「批量全流程」。默认每 30
              分钟扫描一轮； 后台总开关关闭时此项不生效。
            </p>
          </div>
          <button
            type="button"
            role="switch"
            :aria-checked="settingsDraft.auto_trigger === 'true'"
            aria-label="下播自动拉取回放"
            class="relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors duration-200"
            :class="
              settingsDraft.auto_trigger === 'true'
                ? 'bg-brand-600 shadow-[0_0_14px_-2px_var(--color-brand-500)]'
                : 'bg-gray-300'
            "
            @click="
              settingsDraft.auto_trigger = settingsDraft.auto_trigger === 'true' ? 'false' : 'true'
            "
          >
            <span
              class="inline-block h-5 w-5 transform rounded-full bg-[#ffffff] shadow-sm transition-transform duration-200"
              :class="
                settingsDraft.auto_trigger === 'true' ? 'translate-x-[22px]' : 'translate-x-0.5'
              "
            />
          </button>
        </div>
        <label class="block">
          <span class="text-xs text-gray-500">定时拉取回放（cron，留空不启用）</span>
          <input
            v-model.trim="settingsDraft.auto_trigger_schedule"
            type="text"
            placeholder="30 6 * * *（每天 06:30 拉一次）"
            class="mt-1 w-full px-3 py-1.5 text-sm border border-gray-300 rounded-lg focus:ring-2 focus:ring-brand-500 focus:border-brand-500 outline-none font-mono"
          />
          <span class="mt-1 block text-xs text-gray-400">
            五字段 cron（分 时 日 月
            周），按服务器时区判定。到点同步最近「单次最大处理数」条回放并把未完成的入队，
            <b>不需要录制直播</b>——面向只想要回放一条龙的主播。与上面的下播自动拉取可同时开启。
          </span>
        </label>
        <button
          class="w-full px-3 py-1.5 text-sm font-medium rounded-lg bg-brand-600 text-white hover:bg-brand-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          :disabled="store.busy"
          @click="handleSave"
        >
          保存配置
        </button>
      </div>
    </div>
  </div>
</template>
