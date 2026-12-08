// Карточка и диалог задачи расписания v2 (PATCH по id). Тексты (title/
// instructions), модель, день/время, variants, enabled и autoPublish правятся
// здесь; presetKey — read-only бейдж, angle/topic остаются в legacy-редакторе
// (PATCH их не принимает). Сохраняются только изменённые ключи
// (scheduleTaskPatchJson), очистка — explicit JsonNull. Ошибки 400/404/409/503
// показываются inline в диалоге, а не toast'ом.
package ru.memo7.artel.ui.screens.blog

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.serialization.json.JsonObject
import ru.memo7.artel.core.UiState
import ru.memo7.artel.data.api.BlogScheduleDto
import ru.memo7.artel.data.api.ModelsResponse
import ru.memo7.artel.data.api.ScheduleTaskDraft
import ru.memo7.artel.data.api.autoPublishModeOf
import ru.memo7.artel.data.api.scheduleTaskPatchJson
import ru.memo7.artel.ui.components.BentoCard
import ru.memo7.artel.ui.components.PillBadge

private const val TASK_TITLE_MAX = 50
private const val TASK_INSTRUCTIONS_MAX = 8000
private const val TASK_TIMEZONE_MAX = 64
private val TASK_TIME_REGEX = Regex("""^([01]\d|2[0-3]):[0-5]\d$""")

// Порядок как в legacy-редакторе (Пн..Вс); значения 0=Вс..6=Сб.
private val TASK_DAY_OPTIONS = listOf(
    1 to "Пн",
    2 to "Вт",
    3 to "Ср",
    4 to "Чт",
    5 to "Пт",
    6 to "Сб",
    0 to "Вс",
)

@Composable
internal fun ScheduleTaskCard(
    task: BlogScheduleDto,
    onEdit: () -> Unit,
    modifier: Modifier = Modifier,
) {
    BentoCard(modifier = modifier.fillMaxWidth()) {
        Column(Modifier.padding(18.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    scheduleTaskTitle(task.title, task.topic),
                    style = MaterialTheme.typography.titleMedium,
                    modifier = Modifier.weight(1f),
                )
                PillBadge(
                    if (task.enabled) "включена" else "выключена",
                    if (task.enabled) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            presetBadgeLabel(task.presetKey)?.let {
                PillBadge(it, MaterialTheme.colorScheme.tertiary)
            }
            Text(
                "${scheduleSlotLabel(task.dayOfWeek, task.timeLocal)} · ${task.timezone}",
                style = MaterialTheme.typography.bodyMedium,
            )
            Text(
                "Модель: ${task.model ?: "По умолчанию"}",
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Text(
                "Публикация: ${autoPublishLabel(autoPublishModeOf(task.autoPublish))}",
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            TextButton(onClick = onEdit, modifier = Modifier.align(Alignment.End)) {
                Text("Изменить задачу")
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun ScheduleTaskDialog(
    task: BlogScheduleDto,
    models: UiState<ModelsResponse>,
    saveState: OpState,
    onDismiss: () -> Unit,
    onSave: (JsonObject) -> Unit,
) {
    var title by remember(task.id) { mutableStateOf(task.title) }
    var instructions by remember(task.id) { mutableStateOf(task.instructions) }
    var model by remember(task.id) { mutableStateOf(task.model) }
    var dayOfWeek by remember(task.id) { mutableStateOf(task.dayOfWeek) }
    var timeLocal by remember(task.id) { mutableStateOf(task.timeLocal) }
    var timezone by remember(task.id) { mutableStateOf(task.timezone) }
    // R13: храмовый пресет — verbatim, вариантов всегда 1 (как web-модалка).
    var variants by remember(task.id) { mutableStateOf(if (task.presetKey != null) 1 else task.variants) }
    var enabled by remember(task.id) { mutableStateOf(task.enabled) }
    var autoPublishMode by remember(task.id) { mutableStateOf(autoPublishModeOf(task.autoPublish)) }
    var advancedOpen by remember(task.id) { mutableStateOf(false) }
    var modelMenuOpen by remember { mutableStateOf(false) }
    var localError by remember(task.id) { mutableStateOf<String?>(null) }
    // Закрываем только после собственного сохранения: старый OpState.Done при
    // повторном открытии диалога не должен его схлопывать.
    var submitted by remember(task.id) { mutableStateOf(false) }

    val busy = saveState is OpState.Busy
    val isPreset = task.presetKey != null

    LaunchedEffect(saveState) {
        if (submitted && saveState is OpState.Done) onDismiss()
    }

    val allowlist = (models as? UiState.Success)?.data?.models.orEmpty()
    val defaultLabel = (models as? UiState.Success)?.data?.defaultLabel
    val defaultOptionLabel = if (defaultLabel.isNullOrBlank()) "По умолчанию" else "По умолчанию ($defaultLabel)"
    // Текущая модель могла выпасть из allowlist — показываем, но не отправляем без правки.
    val modelOptions = if (task.model != null && task.model !in allowlist) {
        listOf(task.model) + allowlist
    } else {
        allowlist
    }
    val serverError = if (submitted) (saveState as? OpState.Failed)?.message else null
    val error = localError ?: serverError

    fun submit() {
        if (busy) return
        val cleanTitle = title.trim()
        localError = when {
            cleanTitle.isEmpty() -> "Название обязательно"
            cleanTitle.length > TASK_TITLE_MAX -> "Название: до $TASK_TITLE_MAX символов"
            instructions.length > TASK_INSTRUCTIONS_MAX -> "Инструкции: до $TASK_INSTRUCTIONS_MAX символов"
            !TASK_TIME_REGEX.matches(timeLocal.trim()) -> "Время: строго ЧЧ:ММ"
            timezone.isBlank() -> "Таймзона: IANA-имя, например Europe/Moscow"
            else -> null
        }
        if (localError != null) return
        val draft = ScheduleTaskDraft(
            title = cleanTitle,
            instructions = instructions,
            model = model,
            dayOfWeek = dayOfWeek,
            timeLocal = timeLocal.trim(),
            timezone = timezone.trim(),
            variants = if (isPreset) 1 else variants,
            enabled = enabled,
            autoPublishMode = autoPublishMode,
        )
        val body = scheduleTaskPatchJson(task, draft)
        if (body.isEmpty()) {
            localError = "Изменений нет"
            return
        }
        submitted = true
        onSave(body)
    }

    AlertDialog(
        onDismissRequest = { if (!busy) onDismiss() },
        title = { Text("Изменить задачу по расписанию") },
        text = {
            Column(
                modifier = Modifier
                    .heightIn(max = 560.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (isPreset) {
                    PillBadge("храмовый пресет", MaterialTheme.colorScheme.tertiary)
                    Text(
                        "Название и инструкции можно править; presetKey задан сервером. " +
                            "Инструкции выполняются дословно, вариантов всегда 1.",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                OutlinedTextField(
                    value = title,
                    onValueChange = { title = it },
                    modifier = Modifier.fillMaxWidth(),
                    label = { Text("Название задачи") },
                    singleLine = true,
                    enabled = !busy,
                    isError = title.length > TASK_TITLE_MAX,
                    supportingText = { Text("${title.length} / $TASK_TITLE_MAX") },
                )
                OutlinedTextField(
                    value = instructions,
                    onValueChange = { instructions = it },
                    modifier = Modifier.fillMaxWidth(),
                    label = { Text("Инструкции") },
                    minLines = 6,
                    maxLines = 12,
                    enabled = !busy,
                    isError = instructions.length > TASK_INSTRUCTIONS_MAX,
                    supportingText = {
                        Text("Выполняются дословно · ${instructions.length} / $TASK_INSTRUCTIONS_MAX")
                    },
                )
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(
                        "Модель",
                        style = MaterialTheme.typography.labelLarge,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Box {
                        OutlinedButton(
                            onClick = { modelMenuOpen = true },
                            modifier = Modifier.fillMaxWidth(),
                            enabled = !busy,
                        ) {
                            Text(
                                model ?: defaultOptionLabel,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        DropdownMenu(expanded = modelMenuOpen, onDismissRequest = { modelMenuOpen = false }) {
                            DropdownMenuItem(
                                text = { Text(defaultOptionLabel) },
                                onClick = {
                                    model = null
                                    modelMenuOpen = false
                                },
                            )
                            modelOptions.forEach { option ->
                                DropdownMenuItem(
                                    text = {
                                        Text(
                                            if (option in allowlist) option else "$option — нет в allowlist",
                                        )
                                    },
                                    onClick = {
                                        model = option
                                        modelMenuOpen = false
                                    },
                                )
                            }
                        }
                    }
                    if (models is UiState.Error) {
                        Text(
                            "Список моделей недоступен — доступен только дефолт",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.error,
                        )
                    }
                }
                Text(
                    "Условие запуска: еженедельно",
                    style = MaterialTheme.typography.labelLarge,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    TASK_DAY_OPTIONS.forEach { (day, label) ->
                        FilterChip(
                            selected = dayOfWeek == day,
                            onClick = { dayOfWeek = day },
                            label = { Text(label) },
                            enabled = !busy,
                        )
                    }
                }
                OutlinedTextField(
                    value = timeLocal,
                    onValueChange = { timeLocal = it.take(5) },
                    modifier = Modifier.fillMaxWidth(),
                    label = { Text("Время (ЧЧ:ММ)") },
                    singleLine = true,
                    enabled = !busy,
                    isError = !TASK_TIME_REGEX.matches(timeLocal.trim()),
                )
                TextButton(onClick = { advancedOpen = !advancedOpen }, enabled = !busy) {
                    Text(if (advancedOpen) "Дополнительно ▴" else "Дополнительно ▾")
                }
                if (advancedOpen) {
                    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        OutlinedTextField(
                            value = timezone,
                            onValueChange = { timezone = it.take(TASK_TIMEZONE_MAX) },
                            modifier = Modifier.fillMaxWidth(),
                            label = { Text("Таймзона (IANA)") },
                            singleLine = true,
                            enabled = !busy,
                            supportingText = { Text("Например Europe/Moscow") },
                        )
                        Text(
                            "Вариантов поста",
                            style = MaterialTheme.typography.labelLarge,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            (1..3).forEach { value ->
                                FilterChip(
                                    selected = variants == value,
                                    onClick = { variants = value },
                                    label = { Text("$value") },
                                    enabled = !busy && !isPreset,
                                )
                            }
                        }
                        if (isPreset) {
                            Text(
                                "Храмовый пресет: всегда 1 вариант (verbatim)",
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(
                                "Задача включена",
                                style = MaterialTheme.typography.labelLarge,
                                modifier = Modifier.weight(1f),
                            )
                            Switch(
                                checked = enabled,
                                onCheckedChange = { enabled = it },
                                enabled = !busy,
                            )
                        }
                        Text(
                            "Автопубликация",
                            style = MaterialTheme.typography.labelLarge,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            BLOG_AUTO_PUBLISH_OPTIONS.forEach { (mode, label) ->
                                FilterChip(
                                    selected = autoPublishMode == mode,
                                    onClick = { autoPublishMode = mode },
                                    label = { Text(label) },
                                    enabled = !busy,
                                )
                            }
                        }
                        Text(
                            "«Как у блога» наследует правило автопубликации.",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
                error?.let {
                    Text(
                        it,
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.error,
                    )
                }
            }
        },
        confirmButton = {
            TextButton(onClick = { submit() }, enabled = !busy) {
                Text(if (busy) "Сохраняем…" else "Сохранить")
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss, enabled = !busy) { Text("Отмена") }
        },
    )
}
