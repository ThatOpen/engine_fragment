import { FragmentsModel, FragmentsModels } from "../..";
import * as EDIT from "../../../Utils/edit";
import { isIndexRequest } from "../../../Utils/edit";
import { EditRequestType } from "../../../Utils/edit/edit-types";
import { FragmentsConnection } from "../multithreading/fragments-connection";
import { EditUtils } from "../../../Utils/edit/edit-utils";
import { VirtualModelConfig } from "../model/model-types";

// Request types that change what is rendered (geometry, materials,
// transforms or whole elements). Requests outside this set (items without
// samples, relations, metadata, spatial structure, indices) don't affect
// the picture, so the delta model doesn't need to be rebuilt for them.
const RENDER_AFFECTING_REQUESTS = new Set<EditRequestType>([
  EditRequestType.CREATE_MATERIAL,
  EditRequestType.CREATE_REPRESENTATION,
  EditRequestType.CREATE_SAMPLE,
  EditRequestType.CREATE_GLOBAL_TRANSFORM,
  EditRequestType.CREATE_LOCAL_TRANSFORM,
  EditRequestType.UPDATE_MATERIAL,
  EditRequestType.UPDATE_REPRESENTATION,
  EditRequestType.UPDATE_SAMPLE,
  EditRequestType.UPDATE_GLOBAL_TRANSFORM,
  EditRequestType.UPDATE_LOCAL_TRANSFORM,
  EditRequestType.DELETE_MATERIAL,
  EditRequestType.DELETE_REPRESENTATION,
  EditRequestType.DELETE_SAMPLE,
  EditRequestType.DELETE_GLOBAL_TRANSFORM,
  EditRequestType.DELETE_LOCAL_TRANSFORM,
  EditRequestType.DELETE_ITEM,
]);

export class EditHelper {
  private _deltaModels: { [modelId: string]: FragmentsModel[] | null } = {};
  private readonly _fragments: FragmentsModels;
  private readonly _connection: FragmentsConnection;

  constructor(core: FragmentsModels, connection: FragmentsConnection) {
    this._fragments = core;
    this._connection = connection;
  }

  async edit(
    modelId: string,
    actions: EDIT.EditRequest[],
    config = {
      removeRedo: true,
    },
  ) {
    const model = this._fragments.models.list.get(modelId);
    if (!model) {
      throw new Error(`Model ${modelId} not found`);
    }

    // Data-only edits (property sets, relations, attributes, spatial
    // structure...) don't change the rendered picture. Rebuilding the delta
    // model for them causes a visible flash per edit round, so skip the
    // rebuild and keep the current delta visuals. An empty actions array is
    // the "recompute everything" call (undo/redo) and must always rebuild.
    const onlyDataEdits =
      actions.length > 0 &&
      actions.every((action) => !RENDER_AFFECTING_REQUESTS.has(action.type));

    // Get old delta models
    const oldDeltaModels = this._deltaModels[modelId] || [];
    this._deltaModels[modelId] = null;

    // Apply new edits

    // We want to do this when users makes new actions
    // to make sure that the redo actions are not stored
    // We don't want to do this when users uses undo/redo
    if (config.removeRedo) {
      model._setRequests({ undoneRequests: [] });
    }

    const { deltaModelBuffer, ids } = await model._edit(actions);

    // Add local ids to actions.
    // The ids array only contains entries for requests that received new
    // local ids (those that didn't already have one). We must use a
    // separate counter so that pre-existing localIds (e.g. DELETE requests
    // prepended to a CREATE batch) don't shift the mapping.
    let idsIdx = 0;
    for (let i = 0; i < actions.length; i++) {
      const action = actions[i];
      // Indexes are name-keyed; the id solver doesn't allocate localIds
      // for them, so skip the back-fill here too.
      if (isIndexRequest(action)) continue;
      if (action.localId !== undefined) {
        continue;
      }
      action.localId = ids[idsIdx++];
    }

    if (onlyDataEdits) {
      // The virtual model already has the new requests applied; the current
      // delta visuals are still correct. The next render-affecting edit
      // rebuilds the delta from the full request history anyway.
      this._deltaModels[modelId] = oldDeltaModels.length ? oldDeltaModels : null;
      return ids;
    }

    // Load new delta models
    // For now we just generate one, maybe we want to generate multiple in the future?
    const deltaModel = await this.load(deltaModelBuffer as any, model);
    this._deltaModels[modelId] = [deltaModel];
    model.deltaModelId = deltaModel.modelId;

    // Hide the outgoing delta visuals synchronously — dispose() below is
    // async, so without this a frame can render both deltas on top of each
    // other (z-fighting flash).
    for (const oldDeltaModel of oldDeltaModels) {
      oldDeltaModel.object.visible = false;
    }

    // Dispose old delta models and remove from models list
    const deletePromises = [];
    for (const oldDeltaModel of oldDeltaModels) {
      deletePromises.push(oldDeltaModel.dispose());
      this._fragments.models.list.delete(oldDeltaModel.modelId);
    }
    await Promise.all(deletePromises);

    //  Return the local ids of the requests as an array

    return ids;
  }

  async save(modelId: string) {
    const model = this._fragments.models.list.get(modelId);
    if (!model) {
      console.log(`Model ${modelId} not found`);
      return null;
    }

    const parent = model.object.parent;

    const requests = await model._getRequests();

    const camera = model.camera || undefined;
    const newModelBuffer = await model._save();

    // Free up the modelId slot in the worker + registries, but keep the
    // model's THREE object, tiles and materials in scene so the user does
    // not see a blank frame while the new model loads.
    await model.dispose({ keepInScene: true });

    // Load new model with the same id (the slot is now free).
    const newModel = await this._fragments.load(newModelBuffer as any, {
      modelId,
      raw: true,
      camera,
    });

    // If there were some undone actions, pass them to the new model
    await newModel._setRequests({ undoneRequests: requests.undoneRequests });

    if (parent) {
      parent.add(newModel.object);
    }

    // New model is in scene now. Tear down the old visuals.
    model.finalizeDispose();

    // Return actions (e.g. to create action history, control z, etc.)
    return requests;
  }

  async reset(modelId: string) {
    const model = this._fragments.models.list.get(modelId);
    if (!model) {
      console.log(`Model ${modelId} not found`);
      return;
    }

    await model._reset();
    await this.disposeDeltaModels(modelId);
  }

  async getRequests(modelId: string) {
    const model = this._fragments.models.list.get(modelId);
    if (!model) {
      throw new Error(`Model ${modelId} not found`);
    }
    return model._getRequests();
  }

  async getRequestsSince(modelId: string, from: number, generation: number) {
    const model = this._fragments.models.list.get(modelId);
    if (!model) {
      throw new Error(`Model ${modelId} not found`);
    }
    return model._getRequestsSince(from, generation);
  }

  async selectRequest(modelId: string, index: number) {
    const model = this._fragments.models.list.get(modelId);
    if (!model) {
      throw new Error(`Model ${modelId} not found`);
    }
    return model._selectRequest(index);
  }

  /**
   * Refreshes the delta models of the specified Fragments model.
   * @internal
   */
  async _update(modelId: string) {
    const models = this._deltaModels[modelId];
    if (models) {
      const promises = [];
      for (const deltaModel of models) {
        promises.push(deltaModel._refreshView());
      }
      await Promise.all(promises);
    }
  }

  private async disposeDeltaModels(modelId: string) {
    const models = this._deltaModels[modelId];
    if (models) {
      for (const deltaModel of models) {
        await deltaModel.dispose();
      }
      this._deltaModels[modelId] = [];
    }
  }

  private async load(buffer: ArrayBuffer, parentModel: FragmentsModel) {
    const deltaId = EditUtils.DELTA_MODEL_ID;
    const modelId = `${parentModel.modelId}${deltaId}${performance.now()}`;

    const deltaModel = new FragmentsModel(
      modelId,
      this._fragments.models,
      this._connection,
      this._fragments.editor,
    );

    deltaModel._setDeltaModel(parentModel.modelId);

    // Skip model updates until we have the data set
    deltaModel.frozen = true;

    deltaModel.graphicsQuality = this._fragments.settings.graphicsQuality;

    const virtualModelConfig: VirtualModelConfig = {
      multithreading: {
        meshConnectionRate: this._fragments.settings.meshConnectionRate,
        meshConnectionThreshold: this._fragments.settings.meshConnectionThreshold,
        threadUpdaterDelay: this._fragments.settings.threadUpdaterDelay,
      },
    };

    try {
      this._fragments.models.list.set(deltaModel.modelId, deltaModel);
      await deltaModel._setup(buffer, true, virtualModelConfig);
      parentModel.object.add(deltaModel.object);
    } catch (e) {
      this._fragments.models.list.delete(deltaModel.modelId);
      throw e;
    }

    const camera = parentModel.camera;

    if (camera) {
      deltaModel.useCamera(camera);
    }

    // Model has all the data, so it can start updating.
    // Don't use the frozen setter (which fires _refreshView without await).
    // Instead, unfreeze and explicitly await the view refresh + tile processing
    // so that new tiles are in the scene BEFORE we return (and the caller
    // disposes the old delta model).
    (deltaModel as any)._frozen = false;
    await deltaModel._refreshView();
    await this._fragments.models.forceUpdateFinish();

    return deltaModel;
  }
}
