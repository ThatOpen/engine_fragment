interface ReferenceAttr {
  value: number;
  type: 5;
}

interface AttrValue {
  value: string | boolean | number;
  type: number;
  name?: string;
}

export interface RawEntityAttrs {
  /** The IFC class code of the entity, unlike every other key a bare number. */
  type: number;
  [name: string]:
    | AttrValue
    | ReferenceAttr
    | AttrValue[]
    | ReferenceAttr[]
    | number
    | null;
}
