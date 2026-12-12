package com.rimecut.androidactivity

import android.app.Activity
import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.os.Process
import android.provider.DocumentsContract
import android.util.AtomicFile
import androidx.activity.result.ActivityResult
import java.io.File
import java.nio.charset.StandardCharsets
import org.json.JSONObject

/** Pure generation/token gate shared by picker commands and lifecycle callbacks. */
class PickerGenerationGate {
  private enum class State { Pending, ActivityLost, Cancelled, Delivered }

  private val states = linkedMapOf<String, State>()
  private var activeGeneration = 0L

  fun onLoadOrResume(generation: Long) {
    activeGeneration = maxOf(activeGeneration, generation)
  }

  fun begin(token: String, generation: Long): Boolean {
    if (generation != activeGeneration || states.containsKey(token)) return false
    states[token] = State.Pending
    return true
  }

  fun abortBegin(token: String) {
    if (states[token] == State.Pending) states[token] = State.Cancelled
  }

  fun acceptCallback(token: String, generation: Long): Boolean {
    if (generation != activeGeneration || states[token] != State.Pending) return false
    states[token] = State.Delivered
    return true
  }

  fun cancel(token: String, generation: Long) {
    if (generation == activeGeneration && states[token] == State.Pending) {
      states[token] = State.Cancelled
    }
  }

  fun onDestroy(generation: Long, changingConfigurations: Boolean) {
    if (generation != activeGeneration) return
    val replacement = if (changingConfigurations) State.ActivityLost else State.Cancelled
    states.entries
      .filter { it.value == State.Pending }
      .forEach { it.setValue(replacement) }
  }

  /** Claims activity-lost tokens so a new plugin instance can emit one cancellation. */
  fun claimActivityLost(generation: Long): List<String> {
    onLoadOrResume(generation)
    return states.entries
      .filter { it.value == State.ActivityLost }
      .map { entry -> entry.key.also { states[it] = State.Cancelled } }
  }

  fun generation(): Long = activeGeneration
}

/** Prevents duplicate descriptor transfer for one URI within a plugin instance. */
class OutputUriCapabilityGate {
  private val detachedUris = mutableSetOf<String>()

  @Synchronized
  fun beginDetach(uri: String): Boolean = detachedUris.add(uri)

  @Synchronized
  fun abortDetach(uri: String) {
    detachedUris.remove(uri)
  }
}

/** Serializes descriptor detach for a picker-issued or still-persisted URI. */
class MediaUriCapabilityGate(
  private val hasPersistedReadPermission: (String) -> Boolean = { false },
) {
  private val selectedUris = mutableSetOf<String>()
  private val detachedUris = mutableSetOf<String>()

  @Synchronized
  fun register(uris: Collection<String>) {
    selectedUris.addAll(uris)
  }

  @Synchronized
  fun beginDetach(uri: String): Boolean =
    (selectedUris.contains(uri) || hasPersistedReadPermission(uri)) && detachedUris.add(uri)

  @Synchronized
  fun abortDetach(uri: String) {
    detachedUris.remove(uri)
  }

  @Synchronized
  fun finishDetach(uri: String) {
    detachedUris.remove(uri)
  }
}

data class DetachedDescriptorMetadata(
  val detachedFd: Int,
  val offset: Long,
  val length: Long,
  val ownership: String = "transferred-to-consumer",
)

/** Opens content URIs as scoped descriptors and transfers exactly one raw FD. */
class DescriptorTransferBridge(private val contentResolver: ContentResolver) {
  private val retainedOutputDescriptors = mutableMapOf<String, ParcelFileDescriptor>()

  fun openInput(uri: Uri): DetachedDescriptorMetadata {
    val asset = contentResolver.openAssetFileDescriptor(uri, "r")
      ?: error("provider did not return an input asset descriptor")
    return asset.use {
      DetachedDescriptorMetadata(
        detachedFd = it.parcelFileDescriptor.detachFd(),
        offset = it.startOffset,
        length = it.declaredLength,
      )
    }
  }

  @Synchronized
  fun openOutput(uri: Uri): DetachedDescriptorMetadata {
    val uriString = uri.toString()
    check(!retainedOutputDescriptors.containsKey(uriString)) {
      "output descriptor is already retained"
    }
    val providerDescriptor = contentResolver.openFileDescriptor(uri, "rwt")
      ?: error("provider did not return an output descriptor")
    var transferredDescriptor: ParcelFileDescriptor? = null
    try {
      transferredDescriptor = ParcelFileDescriptor.dup(providerDescriptor.fileDescriptor)
      val metadata = DetachedDescriptorMetadata(
        detachedFd = transferredDescriptor.detachFd(),
        offset = 0,
        length = -1,
      )
      retainedOutputDescriptors[uriString] = providerDescriptor
      return metadata
    } catch (error: Exception) {
      transferredDescriptor?.close()
      providerDescriptor.close()
      throw error
    }
  }

  /** Closes the provider-owned descriptor after the transferred writer has finalized. */
  @Synchronized
  fun completeOutput(uri: Uri): Boolean {
    val descriptor = retainedOutputDescriptors.remove(uri.toString()) ?: return false
    descriptor.close()
    return true
  }

  @Synchronized
  fun hasRetainedOutput(uri: Uri): Boolean =
    retainedOutputDescriptors.containsKey(uri.toString())
}

enum class PersistableGrantDisposition {
  PersistedReadWriteVerified,
  PersistedWriteVerified,
  EphemeralNoPersistableFlag,
  EphemeralReadOnly,
  EphemeralSecurityException,
  EphemeralVerificationMissing,
}

data class PersistableGrantProbe(
  val rawGrantFlags: Int,
  val desiredPersistFlags: Int,
  val heldPersistedFlags: Int,
  val disposition: PersistableGrantDisposition,
)

sealed class CapturedCreateDocumentResult {
  data class Accepted(
    val uri: Uri,
    val rawGrantFlags: Int,
    val grantProbe: PersistableGrantProbe,
  ) : CapturedCreateDocumentResult()

  data class Rejected(
    val reason: String,
    val uri: Uri? = null,
    val rawGrantFlags: Int = 0,
    val grantProbe: PersistableGrantProbe? = null,
  ) : CapturedCreateDocumentResult()
}

/** Captures raw ActivityResult flags and validates that the provider is writable. */
class CreateDocumentResultProcessor(
  private val contentResolver: ContentResolver,
  private val faultInjector: ((JournalFaultPoint) -> Boolean)? = null,
) {
  fun capture(result: ActivityResult): CapturedCreateDocumentResult {
    val data = result.data
    val uri = data?.data
    val rawFlags = data?.flags ?: 0
    if (result.resultCode != Activity.RESULT_OK || uri == null) {
      return CapturedCreateDocumentResult.Rejected("export target cancelled")
    }
    if (rawFlags and Intent.FLAG_GRANT_WRITE_URI_PERMISSION == 0) {
      return CapturedCreateDocumentResult.Rejected(
        "provider did not grant write access", uri, rawFlags,
      )
    }

    val grantProbe = probePersistableGrant(uri, rawFlags)
    val descriptor = try {
      contentResolver.openFileDescriptor(uri, "rw")
    } catch (error: Exception) {
      return CapturedCreateDocumentResult.Rejected(
        error.message ?: "provider rejected write access", uri, rawFlags, grantProbe,
      )
    } ?: return CapturedCreateDocumentResult.Rejected(
      "provider did not return a file descriptor", uri, rawFlags, grantProbe,
    )
    descriptor.close()
    return CapturedCreateDocumentResult.Accepted(uri, rawFlags, grantProbe)
  }

  fun probePersistableGrant(uri: Uri, rawFlags: Int): PersistableGrantProbe {
    val desiredFlags = rawFlags and (
      Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
    )
    if (rawFlags and Intent.FLAG_GRANT_WRITE_URI_PERMISSION == 0) {
      return PersistableGrantProbe(rawFlags, desiredFlags, 0, PersistableGrantDisposition.EphemeralReadOnly)
    }
    if (rawFlags and Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION == 0) {
      return PersistableGrantProbe(rawFlags, desiredFlags, 0, PersistableGrantDisposition.EphemeralNoPersistableFlag)
    }
    try {
      if (faultInjector?.invoke(JournalFaultPoint.TakeBefore) == true) throw SecurityException("injected take failure")
      contentResolver.takePersistableUriPermission(uri, desiredFlags)
      if (faultInjector?.invoke(JournalFaultPoint.TakeAfter) == true) throw SecurityException("injected take failure")
    } catch (_: SecurityException) {
      return PersistableGrantProbe(rawFlags, desiredFlags, 0, PersistableGrantDisposition.EphemeralSecurityException)
    }
    if (faultInjector?.invoke(JournalFaultPoint.VerifyBefore) == true) {
      return PersistableGrantProbe(rawFlags, desiredFlags, 0, PersistableGrantDisposition.EphemeralVerificationMissing)
    }
    val held = contentResolver.persistedUriPermissions.firstOrNull { it.uri == uri }
    val heldFlags = held?.let {
      (if (it.isReadPermission) Intent.FLAG_GRANT_READ_URI_PERMISSION else 0) or
        (if (it.isWritePermission) Intent.FLAG_GRANT_WRITE_URI_PERMISSION else 0)
    } ?: 0
    val disposition = when {
      heldFlags and Intent.FLAG_GRANT_WRITE_URI_PERMISSION == 0 ->
        PersistableGrantDisposition.EphemeralVerificationMissing
      heldFlags and Intent.FLAG_GRANT_READ_URI_PERMISSION != 0 ->
        PersistableGrantDisposition.PersistedReadWriteVerified
      else -> PersistableGrantDisposition.PersistedWriteVerified
    }
    if (faultInjector?.invoke(JournalFaultPoint.VerifyAfter) == true) {
      return PersistableGrantProbe(rawFlags, desiredFlags, 0, PersistableGrantDisposition.EphemeralVerificationMissing)
    }
    return PersistableGrantProbe(rawFlags, desiredFlags, heldFlags, disposition)
  }
}

data class PendingExportGrant(
  val token: String,
  val uri: String,
  val rawGrantFlags: Int,
  val heldPersistedFlags: Int,
  val permissionDisposition: String,
  val writerPid: Int,
  val permissionTransactionState: String = "AcquirePending",
  val cleanupState: String = "PendingAction",
  val providerActionCompleted: Boolean = false,
  val deleteRequested: Boolean = true,
)

enum class GrantRecovery { SameProcess, AutoCleaned, ManualCleanupRequired, NoRecord }

enum class JournalFaultPoint {
  FsyncBefore,
  FsyncAfter,
  TakeBefore,
  TakeAfter,
  VerifyBefore,
  VerifyAfter,
  ProviderDeleteBefore,
  ProviderDeleteAfter,
  ReleaseBefore,
  ReleaseAfter,
  ReleaseVerifyBefore,
  ReleaseVerifyAfter,
  FinalJournalDeleteBefore,
  FinalJournalDeleteAfter,
}

private enum class PermissionTransactionState {
  AcquirePending,
  EphemeralOnly,
  PersistedWriteVerified,
  PersistedReadWriteVerified,
  FinishReleasePending,
  CleanupCompletedReleasePending,
  ReleaseFailed,
  Released,
}

private enum class CleanupActionState { PendingAction, ClaimedAction, RetryableAction, ActionCompleted, ManualCleanupRequired }

/** Crash-consistent single-record journal for the current export target. */
class ExportGrantJournal(
  context: Context,
  private val failBeforeFsync: (() -> Boolean)? = null,
  private val faultInjector: ((JournalFaultPoint) -> Boolean)? = null,
) {
  private val appContext = context.applicationContext
  private val journalFile = File(appContext.filesDir, "rimecut-export-grant-v1.json")
  private val atomicFile = AtomicFile(journalFile)
  private var corrupt = false

  private fun permissionState(disposition: String): PermissionTransactionState = when {
    disposition == PersistableGrantDisposition.PersistedWriteVerified.name ->
      PermissionTransactionState.PersistedWriteVerified
    disposition == PersistableGrantDisposition.PersistedReadWriteVerified.name ->
      PermissionTransactionState.PersistedReadWriteVerified
    else -> PermissionTransactionState.EphemeralOnly
  }

  private fun write(record: PendingExportGrant, state: PermissionTransactionState): Boolean {
    val json = JSONObject().apply {
      put("version", 1)
      put("token", record.token)
      put("uri", record.uri)
      put("rawGrantFlags", record.rawGrantFlags)
      put("heldPersistedFlags", record.heldPersistedFlags)
      put("permissionDisposition", record.permissionDisposition)
      put("permissionTransactionState", state.name)
      put("cleanupState", when (state) {
        PermissionTransactionState.ReleaseFailed -> CleanupActionState.RetryableAction.name
        PermissionTransactionState.Released -> CleanupActionState.ActionCompleted.name
        PermissionTransactionState.FinishReleasePending,
        PermissionTransactionState.CleanupCompletedReleasePending -> CleanupActionState.ClaimedAction.name
        else -> CleanupActionState.PendingAction.name
      })
      put("providerActionCompleted", record.providerActionCompleted)
      put("deleteRequested", record.deleteRequested)
      put("writerPid", record.writerPid)
    }
    val stream = try {
      atomicFile.startWrite()
    } catch (_: Exception) {
      return false
    }
    return try {
      stream.write(json.toString().toByteArray(StandardCharsets.UTF_8))
      if (failBeforeFsync?.invoke() == true || faultInjector?.invoke(JournalFaultPoint.FsyncBefore) == true) {
        error("injected fsync failure")
      }
      stream.fd.sync()
      if (faultInjector?.invoke(JournalFaultPoint.FsyncAfter) == true) {
        error("injected post-fsync failure")
      }
      atomicFile.finishWrite(stream)
      true
    } catch (_: Exception) {
      atomicFile.failWrite(stream)
      false
    }
  }

  @Synchronized
  fun recordAcquirePending(token: String, uri: String, rawGrantFlags: Int): Boolean = write(
    PendingExportGrant(token, uri, rawGrantFlags, 0, "ephemeral", Process.myPid()),
    PermissionTransactionState.AcquirePending,
  )

  @Synchronized
  fun recordPending(record: PendingExportGrant): Boolean = write(record, permissionState(record.permissionDisposition))

  @Synchronized
  fun recordVerified(record: PendingExportGrant): Boolean = write(record, permissionState(record.permissionDisposition))

  @Synchronized
  fun recover(): PendingExportGrant? {
    if (!journalFile.exists()) return null
    val json = try {
      JSONObject(journalFile.readText(StandardCharsets.UTF_8))
    } catch (_: Exception) {
      corrupt = true
      return null
    }
    if (json.optInt("version", 0) != 1 ||
      json.optString("permissionTransactionState").isEmpty() ||
      json.optString("cleanupState").isEmpty() ||
      json.optString("permissionTransactionState") == PermissionTransactionState.Released.name &&
        !json.optBoolean("providerActionCompleted", false)
    ) {
      corrupt = true
      return null
    }
    return PendingExportGrant(
      json.optString("token").takeIf(String::isNotEmpty) ?: return null,
      json.optString("uri").takeIf(String::isNotEmpty) ?: return null,
      json.optInt("rawGrantFlags", 0),
      json.optInt("heldPersistedFlags", 0),
      json.optString("permissionDisposition", "ephemeral"),
      json.optInt("writerPid", 0),
      json.optString("permissionTransactionState"),
      json.optString("cleanupState"),
      json.optBoolean("providerActionCompleted", false),
      json.optBoolean("deleteRequested", true),
    )
  }

  @Synchronized
  fun clear(): Boolean {
    if (faultInjector?.invoke(JournalFaultPoint.FinalJournalDeleteBefore) == true) return false
    return try {
      val deleted = if (journalFile.exists()) journalFile.delete() else true
      if (faultInjector?.invoke(JournalFaultPoint.FinalJournalDeleteAfter) == true) return false
      deleted
    } catch (_: Exception) {
      false
    }
  }

  @Synchronized
  fun hasRecordFor(uri: Uri): Boolean = recover()?.uri == uri.toString()

  @Synchronized
  fun canOpenOutput(uri: Uri): Boolean {
    val record = recover() ?: return false
    if (record.uri != uri.toString()) return false
    return record.permissionTransactionState in setOf(
      PermissionTransactionState.EphemeralOnly.name,
      PermissionTransactionState.PersistedWriteVerified.name,
      PermissionTransactionState.PersistedReadWriteVerified.name,
    )
  }

  @Synchronized
  fun complete(uri: Uri, delete: Boolean, contentResolver: ContentResolver): Boolean {
    val record = recover() ?: return true
    if (record.uri != uri.toString()) return false
    if (record.permissionTransactionState == PermissionTransactionState.Released.name) return clear()
    val heldBefore = actualHeldFlags(contentResolver, uri)
    val pendingState = if (delete) {
      PermissionTransactionState.CleanupCompletedReleasePending
    } else {
      PermissionTransactionState.FinishReleasePending
    }
    var transactionRecord = record.copy(
      heldPersistedFlags = heldBefore,
      permissionTransactionState = pendingState.name,
      cleanupState = CleanupActionState.ClaimedAction.name,
      deleteRequested = delete,
    )
    if (!write(transactionRecord, pendingState)) return false
    if (delete && !record.providerActionCompleted) {
      if (faultInjector?.invoke(JournalFaultPoint.ProviderDeleteBefore) == true) return false
      val deleted = try {
        if (DocumentsContract.isDocumentUri(appContext, uri)) {
          DocumentsContract.deleteDocument(contentResolver, uri)
        } else {
          contentResolver.delete(uri, null, null) > 0
        }
      } catch (_: Exception) {
        false
      }
      if (!deleted) return false
      if (faultInjector?.invoke(JournalFaultPoint.ProviderDeleteAfter) == true) return false
      val completedProviderAction = transactionRecord.copy(
          heldPersistedFlags = heldBefore,
          permissionTransactionState = pendingState.name,
          cleanupState = CleanupActionState.ClaimedAction.name,
          providerActionCompleted = true,
          deleteRequested = true,
        )
      if (!write(completedProviderAction, pendingState)) return false
      transactionRecord = completedProviderAction
    }
    val heldAfter = actualHeldFlags(contentResolver, uri)
    try {
      if (heldAfter != 0) {
        if (faultInjector?.invoke(JournalFaultPoint.ReleaseBefore) == true) {
          write(transactionRecord.copy(
            heldPersistedFlags = heldAfter,
            permissionTransactionState = PermissionTransactionState.ReleaseFailed.name,
            cleanupState = CleanupActionState.RetryableAction.name,
          ), PermissionTransactionState.ReleaseFailed)
          return false
        }
        contentResolver.releasePersistableUriPermission(uri, heldAfter)
        if (faultInjector?.invoke(JournalFaultPoint.ReleaseAfter) == true) {
          write(transactionRecord.copy(
            heldPersistedFlags = heldAfter,
            permissionTransactionState = PermissionTransactionState.ReleaseFailed.name,
            cleanupState = CleanupActionState.RetryableAction.name,
          ), PermissionTransactionState.ReleaseFailed)
          return false
        }
      }
    } catch (_: Exception) {
      write(transactionRecord.copy(
        heldPersistedFlags = heldAfter,
        permissionTransactionState = PermissionTransactionState.ReleaseFailed.name,
        cleanupState = CleanupActionState.RetryableAction.name,
      ), PermissionTransactionState.ReleaseFailed)
      return false
    }
    if (faultInjector?.invoke(JournalFaultPoint.ReleaseVerifyBefore) == true) {
      write(transactionRecord.copy(
        heldPersistedFlags = heldAfter,
        permissionTransactionState = PermissionTransactionState.ReleaseFailed.name,
        cleanupState = CleanupActionState.RetryableAction.name,
      ), PermissionTransactionState.ReleaseFailed)
      return false
    }
    val remainingFlags = actualHeldFlags(contentResolver, uri)
    if (faultInjector?.invoke(JournalFaultPoint.ReleaseVerifyAfter) == true) {
      write(transactionRecord.copy(
        heldPersistedFlags = remainingFlags,
        permissionTransactionState = PermissionTransactionState.ReleaseFailed.name,
        cleanupState = CleanupActionState.RetryableAction.name,
      ), PermissionTransactionState.ReleaseFailed)
      return false
    }
    if (remainingFlags != 0) {
      write(transactionRecord.copy(
        heldPersistedFlags = remainingFlags,
        permissionTransactionState = PermissionTransactionState.ReleaseFailed.name,
        cleanupState = CleanupActionState.RetryableAction.name,
      ), PermissionTransactionState.ReleaseFailed)
      return false
    }
    return write(transactionRecord.copy(
      heldPersistedFlags = 0,
      permissionTransactionState = PermissionTransactionState.Released.name,
      cleanupState = CleanupActionState.ActionCompleted.name,
      providerActionCompleted = true,
      deleteRequested = delete,
    ), PermissionTransactionState.Released) && clear()
  }

  private fun actualHeldFlags(contentResolver: ContentResolver, uri: Uri): Int {
    val held = contentResolver.persistedUriPermissions.firstOrNull { it.uri == uri } ?: return 0
    return (if (held.isReadPermission) Intent.FLAG_GRANT_READ_URI_PERMISSION else 0) or
      (if (held.isWritePermission) Intent.FLAG_GRANT_WRITE_URI_PERMISSION else 0)
  }

  @Synchronized
  fun reconcileAfterRestart(contentResolver: ContentResolver): GrantRecovery {
    val record = recover() ?: return if (corrupt) GrantRecovery.ManualCleanupRequired else GrantRecovery.NoRecord
    if (record.writerPid == Process.myPid()) return GrantRecovery.SameProcess
    if (record.permissionTransactionState == PermissionTransactionState.Released.name) {
      return if (clear()) GrantRecovery.AutoCleaned else GrantRecovery.ManualCleanupRequired
    }
    val uri = Uri.parse(record.uri)
    val heldFlags = actualHeldFlags(contentResolver, uri)
    // AcquirePending may be observed after a crash between take/verify and
    // the Verified fsync. The raw persistable flag plus an actual held WRITE
    // grant is sufficient to converge that record to the verified path.
    val verified = (record.permissionDisposition.startsWith("Persisted") ||
      record.rawGrantFlags and Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION != 0) &&
      heldFlags and Intent.FLAG_GRANT_WRITE_URI_PERMISSION != 0
    if (!verified) return GrantRecovery.ManualCleanupRequired
    return try {
      if (!complete(uri, delete = record.deleteRequested, contentResolver)) GrantRecovery.ManualCleanupRequired
      else GrantRecovery.AutoCleaned
    } catch (_: Exception) { GrantRecovery.ManualCleanupRequired }
  }
}
